-- A dashcam wired to the ignition stops reporting when the engine is off, so we
-- often never receive an "engine off" reading: the last reading before power-off
-- says ON, and the first one after power-on says ON again. Treat a gap of 2
-- minutes or more with no reading as the engine having been off, so the next ON
-- counts as a fresh engine start (needed for "next trip starts on the next
-- ignition"). Only this function changes.

CREATE OR REPLACE FUNCTION public.record_vehicle_ignition(
  p_vehicle_id BIGINT,
  p_on BOOLEAN,
  p_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  s vehicle_ignition_state%ROWTYPE;
  v_at TIMESTAMPTZ := LEAST(COALESCE(p_at, now()), now());
  v_driver_id BIGINT;
  c_flap CONSTANT INTERVAL := interval '30 seconds';
  c_gap CONSTANT INTERVAL := interval '2 minutes';
BEGIN
  IF p_vehicle_id IS NULL OR p_on IS NULL THEN
    RETURN;
  END IF;

  SELECT driver_id INTO v_driver_id FROM vehicles WHERE vehicle_id = p_vehicle_id;

  SELECT * INTO s FROM vehicle_ignition_state WHERE vehicle_id = p_vehicle_id FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO vehicle_ignition_state (vehicle_id, ignition_on, on_since, off_since, seen_at)
    VALUES (
      p_vehicle_id, p_on,
      CASE WHEN p_on THEN v_at END,
      CASE WHEN NOT p_on THEN v_at END,
      v_at
    )
    ON CONFLICT (vehicle_id) DO NOTHING;
    PERFORM auto_trip_log(
      CASE WHEN p_on THEN 'ignition_on' ELSE 'ignition_off' END,
      CASE WHEN p_on THEN 'Engine on' ELSE 'Engine off' END,
      v_driver_id, NULL, NULL, NULL, FALSE, jsonb_build_object('first_seen', TRUE), p_vehicle_id);
    RETURN;
  END IF;

  -- Old reading (already seen or older): nothing to do.
  IF v_at <= s.seen_at THEN
    RETURN;
  END IF;

  -- ON after a silence: the dashcam was powered off, so this is a new engine start.
  IF p_on AND s.ignition_on AND v_at - s.seen_at >= c_gap THEN
    UPDATE vehicle_ignition_state
    SET on_since = v_at, off_since = NULL, seen_at = v_at
    WHERE vehicle_id = p_vehicle_id;
    PERFORM auto_trip_log('ignition_on', 'Engine on (dashcam was silent, so the engine had been off)',
      v_driver_id, NULL, NULL, NULL, FALSE,
      jsonb_build_object('silent_since', s.seen_at), p_vehicle_id);
    RETURN;
  END IF;

  IF p_on = s.ignition_on THEN
    UPDATE vehicle_ignition_state SET seen_at = v_at WHERE vehicle_id = p_vehicle_id;
    RETURN;
  END IF;

  IF p_on THEN
    IF s.off_since IS NOT NULL AND s.on_since IS NOT NULL AND v_at - s.off_since < c_flap THEN
      UPDATE vehicle_ignition_state
      SET ignition_on = TRUE, off_since = NULL, seen_at = v_at
      WHERE vehicle_id = p_vehicle_id;
    ELSE
      UPDATE vehicle_ignition_state
      SET ignition_on = TRUE, on_since = v_at, off_since = NULL, seen_at = v_at
      WHERE vehicle_id = p_vehicle_id;
      PERFORM auto_trip_log('ignition_on', 'Engine on', v_driver_id, NULL, NULL, NULL, FALSE,
        '{}'::jsonb, p_vehicle_id);
    END IF;
  ELSE
    UPDATE vehicle_ignition_state
    SET ignition_on = FALSE, off_since = v_at, seen_at = v_at
    WHERE vehicle_id = p_vehicle_id;
    PERFORM auto_trip_log('ignition_off', 'Engine off', v_driver_id, NULL, NULL, NULL, FALSE,
      '{}'::jsonb, p_vehicle_id);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_vehicle_ignition(BIGINT, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_vehicle_ignition(BIGINT, BOOLEAN, TIMESTAMPTZ) TO service_role;

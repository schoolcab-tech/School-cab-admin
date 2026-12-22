-- Trips left open by mistake must not alert parents.
-- The cab alerts ("Cab arriving in 10 min", "Your cab has arrived", auto pickup and
-- drop) used the driver's newest open trip however old it was. They now ignore trips
-- that started more than 6 hours ago. Nothing else in the function changes: this
-- edits the live version in place, and stops with an error if it is not as expected.

DO $do$
DECLARE
  v_def TEXT := pg_get_functiondef('public.handle_driver_location_proximity()'::regprocedure);
  v_old TEXT := 'AND ts.status IN (''started'', ''in_progress'')
  ORDER BY ts.created_at DESC';
  v_new TEXT := 'AND ts.status IN (''started'', ''in_progress'')
    AND COALESCE(ts.actual_start_time, ts.created_at) > NOW() - INTERVAL ''6 hours''
  ORDER BY ts.created_at DESC';
BEGIN
  IF position(v_new IN v_def) > 0 THEN
    RAISE NOTICE 'Already applied';
    RETURN;
  END IF;
  IF (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old) <> 1 THEN
    RAISE EXCEPTION 'handle_driver_location_proximity() is not as expected; nothing was changed';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END;
$do$;

-- Trips still open after 6 hours. Close these by hand after checking them.
SELECT t.trip_session_id, d.name AS driver, d.cab_number, t.trip_type,
  t.actual_start_time AT TIME ZONE 'Asia/Kolkata' AS started
FROM public.trip_sessions t
LEFT JOIN public.drivers d ON d.driver_id = t.driver_id
WHERE t.status IN ('started', 'in_progress')
  AND COALESCE(t.actual_start_time, t.created_at) < now() - INTERVAL '6 hours'
ORDER BY t.actual_start_time;

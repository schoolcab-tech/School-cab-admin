-- Later morning trips start when the cab drives out of the school zone with the
-- engine running. That edge was 1.5 x the school radius (225 m by default); it is
-- now the school radius itself (150 m by default). Only this function changes.

CREATE OR REPLACE FUNCTION public.auto_trip_process_vehicle(p_vehicle_id BIGINT, p_driver_id BIGINT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  ign vehicle_ignition_state%ROWTYPE;
  v_has_ign BOOLEAN;
  v_ign_on BOOLEAN := FALSE;
  loc RECORD;
  v_fresh BOOLEAN := FALSE;
  v_active RECORD;
  v_leg TEXT;
  it RECORD;
  st RECORD;
  r auto_trip_runs%ROWTYPE;
  v_found_run BOOLEAN;
  v_done BOOLEAN;
  v_prev_end TIMESTAMPTZ;
  v_prev_known BOOLEAN;
  v_prev_at_school BOOLEAN;
  v_evening_open TIMESTAMPTZ;
  v_expires TIMESTAMPTZ;
  v_start BOOLEAN;
  v_why TEXT;
  v_session BIGINT;
  v_first RECORD;
  v_eta_min NUMERIC;
  v_dist DOUBLE PRECISION;
  v_session_end TIMESTAMPTZ;
BEGIN
  SELECT * INTO ign FROM vehicle_ignition_state WHERE vehicle_id = p_vehicle_id;
  v_has_ign := FOUND;
  IF v_has_ign AND ign.seen_at > now() - interval '3 minutes' THEN
    v_ign_on := ign.ignition_on OR (ign.off_since IS NOT NULL AND ign.off_since > now() - interval '30 seconds');
  END IF;

  SELECT latitude::float8 AS lat, longitude::float8 AS lng, last_seen_at INTO loc
  FROM driver_locations WHERE driver_id = p_driver_id;
  v_fresh := loc.lat IS NOT NULL AND loc.last_seen_at > now() - interval '3 minutes';

  -- 1. The driver already has a trip running: watch it, start nothing.
  SELECT trip_session_id, school_id, trip_type, driver_trip_id, actual_start_time INTO v_active
  FROM trip_sessions
  WHERE driver_id = p_driver_id AND status IN ('started', 'in_progress')
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    v_leg := CASE v_active.trip_type WHEN 'pickup' THEN 'morning' WHEN 'drop' THEN 'evening' END;
    IF v_leg IS NULL THEN
      RETURN;
    END IF;

    SELECT * INTO st FROM auto_trip_chain(p_driver_id, v_today) c
    WHERE c.school_id = v_active.school_id AND c.leg = v_leg
    ORDER BY (COALESCE(c.driver_trip_id, 0) = COALESCE(v_active.driver_trip_id, 0)) DESC, c.chain_pos
    LIMIT 1;
    IF NOT FOUND THEN
      RETURN; -- school not switched on, or no schedule today
    END IF;

    SELECT * INTO r FROM auto_trip_runs WHERE trip_session_id = v_active.trip_session_id;
    v_found_run := FOUND;
    IF NOT v_found_run THEN
      SELECT * INTO r FROM auto_trip_runs
      WHERE run_date = v_today AND driver_id = p_driver_id AND school_id = v_active.school_id
        AND leg = v_leg AND COALESCE(driver_trip_id, 0) = COALESCE(v_active.driver_trip_id, 0);
      IF FOUND THEN
        PERFORM auto_trip_log('manual_start', 'Driver started this trip by hand',
          p_driver_id, r.school_id, r.run_id, v_active.trip_session_id, r.is_trial,
          jsonb_build_object('engine_status', r.status, 'engine_started_at', r.started_at,
            'engine_tracking_since', r.tracking_since),
          p_vehicle_id);
        UPDATE auto_trip_runs
        SET trip_session_id = v_active.trip_session_id,
            status = CASE WHEN status = 'started' THEN 'started' ELSE 'manual' END,
            started_at = COALESCE(started_at, v_active.actual_start_time),
            ended_at = NULL, end_reason = NULL,
            updated_at = now()
        WHERE run_id = r.run_id
        RETURNING * INTO r;
      ELSE
        INSERT INTO auto_trip_runs (
          run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, chain_pos,
          status, is_trial, trip_session_id, started_at
        ) VALUES (
          v_today, p_driver_id, p_vehicle_id, v_active.school_id, v_leg, v_active.driver_trip_id, 0,
          'manual', st.mode = 'trial', v_active.trip_session_id, v_active.actual_start_time
        )
        RETURNING * INTO r;
        PERFORM auto_trip_log('manual_start', 'Driver started this trip by hand',
          p_driver_id, r.school_id, r.run_id, v_active.trip_session_id, r.is_trial, '{}'::jsonb, p_vehicle_id);
      END IF;
    END IF;

    PERFORM auto_trip_watch_run(r.run_id, st.school_lat, st.school_lng, st.school_radius_m,
      st.school_dwell_seconds, st.undropped_alert_minutes, st.timeout_minutes, loc.lat, loc.lng, v_fresh);
    RETURN;
  END IF;

  -- 2. No trip running: walk each leg's chain to its next trip.
  SELECT min(c.scheduled_at - make_interval(mins => c.evening_window_minutes)) INTO v_evening_open
  FROM auto_trip_chain(p_driver_id, v_today) c
  WHERE c.leg = 'evening' AND c.scheduled_at IS NOT NULL;

  FOREACH v_leg IN ARRAY ARRAY['morning', 'evening'] LOOP
    v_prev_end := NULL;
    v_prev_known := FALSE; -- TRUE once a previous trip in this leg really finished
    v_prev_at_school := FALSE; -- and it finished at school

    FOR it IN
      SELECT * FROM auto_trip_chain(p_driver_id, v_today) c WHERE c.leg = v_leg ORDER BY c.chain_pos
    LOOP
      SELECT * INTO r FROM auto_trip_runs
      WHERE run_date = v_today AND driver_id = p_driver_id AND school_id = it.school_id
        AND leg = v_leg AND COALESCE(driver_trip_id, 0) = COALESCE(it.driver_trip_id, 0);
      v_found_run := FOUND;

      -- Done already? Our own record, or a trip the driver ran by hand today.
      v_done := v_found_run AND r.status IN ('completed', 'skipped');
      IF v_done THEN
        v_prev_end := r.ended_at;
        v_prev_known := r.end_reason IS DISTINCT FROM 'missed';
        v_prev_at_school := r.end_reason = 'reached_school'
          OR EXISTS (
            SELECT 1 FROM trip_sessions t
            WHERE t.trip_session_id = r.trip_session_id
              AND auto_trip_distance_m(t.end_latitude::float8, t.end_longitude::float8,
                    it.school_lat, it.school_lng) <= it.school_radius_m * 1.5
          );
        CONTINUE;
      END IF;

      SELECT max(t.actual_end_time) INTO v_session_end
      FROM trip_sessions t
      WHERE t.driver_id = p_driver_id
        AND t.school_id = it.school_id
        AND t.trip_type = CASE v_leg WHEN 'morning' THEN 'pickup' ELSE 'drop' END
        AND t.status NOT IN ('started', 'in_progress')
        AND (t.actual_start_time AT TIME ZONE 'Asia/Kolkata')::date = v_today
        AND (
          COALESCE(t.driver_trip_id, 0) = COALESCE(it.driver_trip_id, 0)
          OR t.driver_trip_id IS NULL -- a whole-school trip by hand covers every trip there
          OR t.trip_session_id = r.trip_session_id
        );
      IF v_session_end IS NOT NULL
         OR (v_found_run AND r.trip_session_id IS NOT NULL AND v_session_end IS NULL
             AND EXISTS (SELECT 1 FROM trip_sessions t WHERE t.trip_session_id = r.trip_session_id
                         AND t.status NOT IN ('started', 'in_progress'))) THEN
        v_session_end := COALESCE(v_session_end, now());
        IF v_found_run THEN
          UPDATE auto_trip_runs
          SET status = 'completed', ended_at = COALESCE(ended_at, v_session_end),
              end_reason = COALESCE(end_reason, 'ended_by_hand'), updated_at = now()
          WHERE run_id = r.run_id;
        ELSE
          INSERT INTO auto_trip_runs (
            run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, trip_name, chain_pos,
            scheduled_at, status, is_trial, ended_at, end_reason
          ) VALUES (
            v_today, p_driver_id, p_vehicle_id, it.school_id, v_leg, it.driver_trip_id, it.trip_name,
            it.chain_pos, it.scheduled_at, 'completed', it.mode = 'trial', v_session_end, 'ended_by_hand'
          ) ON CONFLICT DO NOTHING;
        END IF;
        v_prev_end := v_session_end;
        v_prev_known := TRUE;
        v_prev_at_school := EXISTS (
          SELECT 1 FROM trip_sessions t
          WHERE t.driver_id = p_driver_id
            AND t.actual_end_time = v_session_end
            AND auto_trip_distance_m(t.end_latitude::float8, t.end_longitude::float8,
                  it.school_lat, it.school_lng) <= it.school_radius_m * 1.5
        );
        CONTINUE;
      END IF;

      -- Missed? Timed trips expire timeout_minutes after their time.
      v_expires := CASE WHEN it.scheduled_at IS NOT NULL
        THEN it.scheduled_at + make_interval(mins => it.timeout_minutes) END;
      IF v_leg = 'morning' AND v_evening_open IS NOT NULL THEN
        v_expires := LEAST(COALESCE(v_expires, v_evening_open), v_evening_open);
      END IF;
      IF v_expires IS NOT NULL AND now() > v_expires
         AND (NOT v_found_run OR r.status = 'tracking') THEN
        IF v_found_run THEN
          UPDATE auto_trip_runs SET status = 'skipped', ended_at = now(), end_reason = 'missed', updated_at = now()
          WHERE run_id = r.run_id;
        ELSE
          INSERT INTO auto_trip_runs (
            run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, trip_name, chain_pos,
            scheduled_at, status, is_trial, ended_at, end_reason
          ) VALUES (
            v_today, p_driver_id, p_vehicle_id, it.school_id, v_leg, it.driver_trip_id, it.trip_name,
            it.chain_pos, it.scheduled_at, 'skipped', it.mode = 'trial', now(), 'missed'
          ) ON CONFLICT DO NOTHING;
        END IF;
        PERFORM auto_trip_log('trip_missed', format('%s trip %s never started; moving on',
            initcap(v_leg), COALESCE(it.trip_name, it.chain_pos::text)),
          p_driver_id, it.school_id, NULL, NULL, it.mode = 'trial',
          jsonb_build_object('scheduled_at', it.scheduled_at), p_vehicle_id);
        v_prev_end := NULL;
        v_prev_known := FALSE;
        CONTINUE;
      END IF;

      -- A follow-on trip with no time whose previous trip never ran, or whose
      -- later timed trip is already due, can't start: skip it so the chain moves on.
      IF NOT v_found_run AND it.scheduled_at IS NULL AND it.chain_pos > 1
         AND (
           NOT v_prev_known
           OR EXISTS (
             SELECT 1 FROM auto_trip_chain(p_driver_id, v_today) n
             WHERE n.leg = v_leg AND n.chain_pos > it.chain_pos AND n.scheduled_at IS NOT NULL
               AND now() >= n.scheduled_at - make_interval(mins => n.evening_window_minutes)
           )
         ) THEN
        INSERT INTO auto_trip_runs (
          run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, trip_name, chain_pos,
          scheduled_at, status, is_trial, ended_at, end_reason
        ) VALUES (
          v_today, p_driver_id, p_vehicle_id, it.school_id, v_leg, it.driver_trip_id, it.trip_name,
          it.chain_pos, it.scheduled_at, 'skipped', it.mode = 'trial', now(), 'missed'
        ) ON CONFLICT DO NOTHING;
        PERFORM auto_trip_log('trip_missed', format('%s trip %s never started; moving on',
            initcap(v_leg), COALESCE(it.trip_name, it.chain_pos::text)),
          p_driver_id, it.school_id, NULL, NULL, it.mode = 'trial', '{}'::jsonb, p_vehicle_id);
        v_prev_end := NULL;
        v_prev_known := FALSE;
        v_prev_at_school := FALSE;
        CONTINUE;
      END IF;

      -- This is the next trip of the leg.
      IF v_found_run AND r.status IN ('started', 'manual') THEN
        -- A trial run with no real session (a live run always has one).
        PERFORM auto_trip_watch_run(r.run_id, it.school_lat, it.school_lng, it.school_radius_m,
          it.school_dwell_seconds, it.undropped_alert_minutes, it.timeout_minutes, loc.lat, loc.lng, v_fresh);
        EXIT;
      END IF;

      v_start := FALSE;
      v_why := NULL;

      IF v_leg = 'morning' AND v_evening_open IS NOT NULL AND now() >= v_evening_open THEN
        EXIT; -- morning is over for this cab
      END IF;

      IF v_leg = 'morning' AND it.chain_pos = 1 THEN
        IF it.scheduled_at IS NULL
           OR now() < it.scheduled_at - make_interval(mins => it.morning_arm_minutes) THEN
          EXIT;
        END IF;

        IF NOT v_found_run THEN
          IF NOT v_ign_on THEN
            EXIT;
          END IF;
          INSERT INTO auto_trip_runs (
            run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, trip_name, chain_pos,
            scheduled_at, status, is_trial, tracking_since
          ) VALUES (
            v_today, p_driver_id, p_vehicle_id, it.school_id, v_leg, it.driver_trip_id, it.trip_name,
            it.chain_pos, it.scheduled_at, 'tracking', it.mode = 'trial', now()
          ) ON CONFLICT DO NOTHING
          RETURNING * INTO r;
          IF r.run_id IS NULL THEN
            EXIT;
          END IF;
          v_found_run := TRUE;
          PERFORM auto_trip_log('tracking', 'Engine on in the morning window: following the cab quietly',
            p_driver_id, it.school_id, r.run_id, NULL, r.is_trial, '{}'::jsonb, p_vehicle_id);
        END IF;

        -- Tracking: tell parents only once the cab is close to the first child.
        SELECT * INTO v_first FROM auto_trip_roster(p_driver_id, it.school_id, it.driver_trip_id, v_leg, v_today) x
        ORDER BY x.stop_order LIMIT 1;
        IF NOT FOUND THEN
          v_start := TRUE; -- empty roster is handled below
          v_why := 'nobody riding';
        ELSIF v_fresh THEN
          v_dist := auto_trip_distance_m(loc.lat, loc.lng, v_first.pickup_latitude, v_first.pickup_longitude);
          v_eta_min := (v_dist / 1000.0) * 1.4 / 30.0 * 60.0; -- road factor, 30 km/h, as the alerts use
          IF v_eta_min <= it.morning_notify_lead_minutes THEN
            v_start := TRUE;
            v_why := format('about %s min from the first stop', GREATEST(1, round(v_eta_min)));
          END IF;
        END IF;
        IF NOT v_start AND now() >= it.scheduled_at AND v_ign_on THEN
          v_start := TRUE;
          v_why := 'scheduled start time reached';
        END IF;

      ELSIF v_leg = 'morning' THEN
        -- Later morning trips: next ignition after the previous trip, or driving
        -- out of school with the engine still running.
        IF NOT v_prev_known OR NOT v_ign_on THEN
          EXIT;
        END IF;
        IF ign.on_since > v_prev_end THEN
          v_start := TRUE;
          v_why := 'engine on after the previous trip';
        ELSIF v_prev_at_school AND v_fresh
              AND auto_trip_distance_m(loc.lat, loc.lng, it.school_lat, it.school_lng)
                > it.school_radius_m THEN
          v_start := TRUE;
          v_why := 'left school with the engine running';
        END IF;

      ELSIF it.scheduled_at IS NOT NULL THEN
        -- Evening trip with a time.
        IF now() >= it.scheduled_at - make_interval(mins => it.evening_window_minutes) AND v_ign_on THEN
          v_start := TRUE;
          v_why := 'engine on in the dispersal window';
        END IF;

      ELSE
        -- Evening follow-on trip with no time: next ignition after the previous trip.
        IF NOT v_prev_known OR NOT v_ign_on THEN
          EXIT;
        END IF;
        IF ign.on_since > v_prev_end THEN
          v_start := TRUE;
          v_why := 'engine on after the previous trip';
        END IF;
      END IF;

      IF NOT v_start THEN
        EXIT;
      END IF;

      IF NOT v_found_run THEN
        INSERT INTO auto_trip_runs (
          run_date, driver_id, vehicle_id, school_id, leg, driver_trip_id, trip_name, chain_pos,
          scheduled_at, status, is_trial
        ) VALUES (
          v_today, p_driver_id, p_vehicle_id, it.school_id, v_leg, it.driver_trip_id, it.trip_name,
          it.chain_pos, it.scheduled_at, 'tracking', it.mode = 'trial'
        ) ON CONFLICT DO NOTHING
        RETURNING * INTO r;
        IF r.run_id IS NULL THEN
          EXIT;
        END IF;
      END IF;

      -- Nobody riding today: close it quietly, no notifications.
      IF NOT EXISTS (SELECT 1 FROM auto_trip_roster(p_driver_id, it.school_id, it.driver_trip_id, v_leg, v_today)) THEN
        UPDATE auto_trip_runs
        SET status = 'skipped', ended_at = now(), end_reason = 'nobody_riding', updated_at = now()
        WHERE run_id = r.run_id;
        PERFORM auto_trip_log('trip_skipped', 'No students riding today (all absent or none assigned)',
          p_driver_id, it.school_id, r.run_id, NULL, r.is_trial, '{}'::jsonb, p_vehicle_id);
        EXIT;
      END IF;

      IF v_leg = 'evening' AND v_fresh
         AND auto_trip_distance_m(loc.lat, loc.lng, it.school_lat, it.school_lng) > it.school_radius_m THEN
        UPDATE auto_trip_runs SET flags = array_append(flags, 'started_outside_school') WHERE run_id = r.run_id;
      END IF;

      IF it.mode = 'live' AND NOT r.is_trial THEN
        v_session := auto_trip_start_session(r.run_id);
        IF v_session IS NULL THEN
          UPDATE auto_trip_runs
          SET status = 'skipped', ended_at = now(), end_reason = 'nobody_riding', updated_at = now()
          WHERE run_id = r.run_id;
          EXIT;
        END IF;
        UPDATE auto_trip_runs
        SET status = 'started', trip_session_id = v_session, started_at = now(), updated_at = now()
        WHERE run_id = r.run_id;
        PERFORM auto_trip_log('trip_started', format('Trip started automatically: %s', v_why),
          p_driver_id, it.school_id, r.run_id, v_session, FALSE,
          jsonb_build_object('reason', v_why), p_vehicle_id);
      ELSE
        UPDATE auto_trip_runs
        SET status = 'started', started_at = now(), is_trial = TRUE, updated_at = now()
        WHERE run_id = r.run_id;
        PERFORM auto_trip_log('would_start', format('Would start the trip now: %s', v_why),
          p_driver_id, it.school_id, r.run_id, NULL, TRUE,
          jsonb_build_object('reason', v_why), p_vehicle_id);
      END IF;

      RETURN; -- at most one start per tick
    END LOOP;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.auto_trip_process_vehicle(BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;

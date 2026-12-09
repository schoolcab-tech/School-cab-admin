-- Dashcam and phone share this trigger. A dashcam sync re-applies the stored
-- coordinate every 10 seconds, so arrival still runs when the cab is already
-- inside the 150 m radius and the coordinate itself did not change.
-- 10, 5, and 2 minute alerts each send once per trip. The push goes straight
-- to Expo because push_notification_queue has no sender.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.proximity_enqueue_push(
  p_token TEXT,
  p_title TEXT,
  p_message TEXT,
  p_user_id UUID,
  p_data JSONB DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_token IS NULL OR btrim(p_token) = '' THEN
    RETURN;
  END IF;

  BEGIN
    INSERT INTO push_notification_queue (
      notification_token,
      title,
      message,
      status,
      user_id,
      data
    ) VALUES (
      p_token,
      p_title,
      p_message,
      'pending',
      p_user_id,
      p_data
    );
  EXCEPTION
    WHEN undefined_table THEN
      NULL;
  END;

  BEGIN
    PERFORM net.http_post(
      url := 'https://exp.host/--/api/v2/push/send',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body := jsonb_build_object(
        'to', p_token,
        'title', p_title,
        'body', p_message,
        'sound', 'default',
        'priority', 'high',
        'data', COALESCE(p_data, '{}'::jsonb)
      )
    );
  EXCEPTION
    WHEN OTHERS THEN
      NULL;
  END;
END;
$$;

CREATE OR REPLACE FUNCTION public.proximity_claim_alert(
  p_driver_id BIGINT,
  p_alert_key TEXT
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id BIGINT;
BEGIN
  INSERT INTO vehicle_alert_log (driver_id, alert_key, alert_date, last_sent_at)
  VALUES (
    p_driver_id,
    p_alert_key,
    (timezone('Asia/Kolkata', now()))::date,
    now()
  )
  ON CONFLICT (driver_id, alert_key, alert_date) DO NOTHING
  RETURNING id INTO v_id;
  RETURN v_id IS NOT NULL;
EXCEPTION
  WHEN undefined_table THEN
    RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION public.proximity_log_debug(
  p_driver_id BIGINT,
  p_step TEXT,
  p_result TEXT DEFAULT NULL,
  p_meta JSONB DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO bg_debug_log (driver_id, source, step, result, meta, ts)
  VALUES (p_driver_id, 'trigger', p_step, p_result, p_meta, NOW());
EXCEPTION
  WHEN undefined_table THEN
    NULL;
  WHEN OTHERS THEN
    NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- Main proximity trigger function
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.handle_driver_location_proximity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_driver_id BIGINT;
  v_driver_user_id UUID;
  v_driver_name TEXT;
  v_driver_token TEXT;
  v_lat DECIMAL;
  v_lng DECIMAL;
  v_trip_session_id BIGINT;
  v_trip_type TEXT;
  v_drop_title TEXT;
  v_drop_message TEXT;
  v_avg_speed_kmh CONSTANT NUMERIC := 30;
  v_geofence_km CONSTANT NUMERIC := 0.15; -- 150 m — matches driver app foreground geofence
  v_any_inside_geofence BOOLEAN := FALSE;
  v_next_student_id BIGINT;
  v_dist_km NUMERIC;
  v_eta_minutes INT;
  v_applicable_threshold INT;
  v_student RECORD;
  v_parent_token TEXT;
  v_today DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
  v_arrival_title TEXT;
  v_arrival_message TEXT;
  v_approach_title TEXT;
  v_approach_message TEXT;
  v_recent_count INT;
BEGIN
  v_driver_id := NEW.driver_id;
  v_lat := NEW.latitude;
  v_lng := NEW.longitude;

  IF v_driver_id IS NULL OR v_lat IS NULL OR v_lng IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.user_id, d.name, d.notification_token
    INTO v_driver_user_id, v_driver_name, v_driver_token
  FROM drivers d
  WHERE d.driver_id = v_driver_id;

  SELECT ts.trip_session_id, ts.trip_type
    INTO v_trip_session_id, v_trip_type
  FROM trip_sessions ts
  WHERE ts.driver_id = v_driver_id
    AND ts.trip_type IN ('pickup', 'drop')
    AND ts.status IN ('started', 'in_progress')
  ORDER BY ts.created_at DESC
  LIMIT 1;

  IF v_trip_session_id IS NULL THEN
    PERFORM proximity_log_debug(v_driver_id, 'proximity_check', 'no_active_trip');
    RETURN NEW;
  END IF;

  PERFORM proximity_log_debug(v_driver_id, 'proximity_check', 'ok', jsonb_build_object('trip_session_id', v_trip_session_id, 'trip_type', v_trip_type));

  -- ==========================================================================
  -- RETURN JOURNEY (drop) branch: geofence auto-drop + drop notifications
  -- ==========================================================================
  IF v_trip_type = 'drop' THEN
    -- Geofence: auto-mark dropped for every pending student in radius
    FOR v_student IN
      SELECT
        ts_row.student_id,
        ts_row.drop_status,
        ts_row.drop_order,
        s.name AS student_name,
        s.user_id AS parent_user_id,
        s.notification_token AS parent_token,
        COALESCE(ts_row.drop_latitude, s.pickup_latitude) AS drop_latitude,
        COALESCE(ts_row.drop_longitude, s.pickup_longitude) AS drop_longitude
      FROM trip_students ts_row
      JOIN students s ON s.student_id = ts_row.student_id
      WHERE ts_row.trip_session_id = v_trip_session_id
        AND ts_row.drop_status NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled')
        AND COALESCE(ts_row.drop_latitude, s.pickup_latitude) IS NOT NULL
        AND COALESCE(ts_row.drop_longitude, s.pickup_longitude) IS NOT NULL
      ORDER BY COALESCE(ts_row.drop_order, 999), ts_row.student_id
    LOOP
      v_dist_km := calculate_distance_km(
        v_lat, v_lng,
        v_student.drop_latitude, v_student.drop_longitude
      );

      IF v_dist_km IS NULL OR v_dist_km > v_geofence_km THEN
        CONTINUE;
      END IF;

      v_any_inside_geofence := TRUE;

      UPDATE trip_students
      SET
        drop_status = 'dropped',
        drop_time = NOW(),
        updated_at = NOW()
      WHERE trip_session_id = v_trip_session_id
        AND student_id = v_student.student_id
        AND drop_status NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled');

      v_drop_title := 'Your cab has arrived';
      v_drop_message := format('Your cab has arrived. %s has been dropped off.', v_student.student_name);

      INSERT INTO notifications (user_id, type, title, message, is_read)
      VALUES (v_student.parent_user_id, 'student_dropoff', v_drop_title, v_drop_message, FALSE);

      PERFORM proximity_enqueue_push(
        v_student.parent_token,
        v_drop_title,
        v_drop_message,
        v_student.parent_user_id,
        jsonb_build_object(
          'type', 'student_dropoff',
          'studentId', v_student.student_id,
          'studentName', v_student.student_name,
          'tripSessionId', v_trip_session_id
        )
      );

      PERFORM proximity_log_debug(
        v_driver_id,
        'drop_geofence_fire',
        'ok',
        jsonb_build_object(
          'student_id', v_student.student_id,
          'student_name', v_student.student_name,
          'dist_m', round(v_dist_km * 1000)
        )
      );
    END LOOP;

    IF v_any_inside_geofence THEN
      RETURN NEW;
    END IF;

    -- Drop-approaching ETA (10 / 5 min) for the next pending drop student
    SELECT
      ts_row.student_id,
      s.name AS student_name,
      s.user_id AS parent_user_id,
      s.notification_token AS parent_token,
      COALESCE(ts_row.drop_latitude, s.pickup_latitude) AS drop_latitude,
      COALESCE(ts_row.drop_longitude, s.pickup_longitude) AS drop_longitude
    INTO v_student
    FROM trip_students ts_row
    JOIN students s ON s.student_id = ts_row.student_id
    WHERE ts_row.trip_session_id = v_trip_session_id
      AND ts_row.drop_status NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled')
      AND COALESCE(ts_row.drop_latitude, s.pickup_latitude) IS NOT NULL
      AND COALESCE(ts_row.drop_longitude, s.pickup_longitude) IS NOT NULL
    ORDER BY COALESCE(ts_row.drop_order, 999), ts_row.student_id
    LIMIT 1;

    IF v_student.student_id IS NULL THEN
      RETURN NEW;
    END IF;

    v_dist_km := calculate_distance_km(v_lat, v_lng, v_student.drop_latitude, v_student.drop_longitude);
    IF v_dist_km IS NULL OR v_dist_km <= 0 THEN
      RETURN NEW;
    END IF;

    v_dist_km := v_dist_km * 1.4;
    v_eta_minutes := GREATEST(1, ROUND((v_dist_km / v_avg_speed_kmh) * 60)::INT);

    v_applicable_threshold := CASE
      WHEN v_eta_minutes <= 2 THEN 2
      WHEN v_eta_minutes <= 5 THEN 5
      WHEN v_eta_minutes <= 10 THEN 10
      ELSE NULL
    END;

    IF v_applicable_threshold IS NULL THEN
      RETURN NEW;
    END IF;

    v_approach_title := format('Cab arriving in %s min', v_applicable_threshold);
    v_approach_message := format(
      'Your cab will arrive in %s minutes to drop %s home.',
      v_applicable_threshold,
      v_student.student_name
    );

    SELECT COUNT(*) INTO v_recent_count
    FROM notifications n
    WHERE n.user_id = v_student.parent_user_id
      AND n.type = 'driver_approaching_drop'
      AND n.title = v_approach_title
      AND n.created_at >= NOW() - interval '12 hours';

    IF v_recent_count > 0 THEN
      RETURN NEW;
    END IF;

    IF NOT proximity_claim_alert(
      v_driver_id,
      format('drop_eta:%s:%s:%s', v_trip_session_id, v_student.student_id, v_applicable_threshold)
    ) THEN
      RETURN NEW;
    END IF;

    BEGIN
      INSERT INTO notifications (user_id, type, title, message, is_read)
      VALUES (v_student.parent_user_id, 'driver_approaching_drop', v_approach_title, v_approach_message, FALSE);
    EXCEPTION
      WHEN OTHERS THEN
        RETURN NEW;
    END;

    PERFORM proximity_enqueue_push(
      v_student.parent_token,
      v_approach_title,
      v_approach_message,
      v_student.parent_user_id,
      jsonb_build_object(
        'type', 'driver_approaching_drop',
        'studentId', v_student.student_id,
        'studentName', v_student.student_name,
        'etaMinutes', v_applicable_threshold,
        'tripSessionId', v_trip_session_id,
        'driverId', v_driver_id
      )
    );

    RETURN NEW;
  END IF;

  -- ==========================================================================
  -- MORNING PICKUP branch
  -- ==========================================================================
  -- ── Geofence: auto-pickup + arrival notification for every pending student in radius ──
  FOR v_student IN
    SELECT
      ts_row.student_id,
      ts_row.pickup_status,
      ts_row.pickup_order,
      s.name AS student_name,
      s.user_id AS parent_user_id,
      s.notification_token AS parent_token,
      COALESCE(ts_row.pickup_latitude, s.pickup_latitude) AS pickup_latitude,
      COALESCE(ts_row.pickup_longitude, s.pickup_longitude) AS pickup_longitude
    FROM trip_students ts_row
    JOIN students s ON s.student_id = ts_row.student_id
    WHERE ts_row.trip_session_id = v_trip_session_id
      AND ts_row.pickup_status NOT IN ('picked_up', 'absent', 'cancelled')
      AND COALESCE(ts_row.pickup_latitude, s.pickup_latitude) IS NOT NULL
      AND COALESCE(ts_row.pickup_longitude, s.pickup_longitude) IS NOT NULL
    ORDER BY COALESCE(ts_row.pickup_order, 999), ts_row.student_id
  LOOP
    v_dist_km := calculate_distance_km(
      v_lat, v_lng,
      v_student.pickup_latitude, v_student.pickup_longitude
    );

    IF v_dist_km IS NULL OR v_dist_km > v_geofence_km THEN
      CONTINUE;
    END IF;

    v_any_inside_geofence := TRUE;

    UPDATE trip_students
    SET
      pickup_status = 'picked_up',
      pickup_time = NOW(),
      updated_at = NOW()
    WHERE trip_session_id = v_trip_session_id
      AND student_id = v_student.student_id
      AND pickup_status NOT IN ('picked_up', 'absent', 'cancelled');

    -- Mark present unless parent already marked absent for today
    IF NOT EXISTS (
      SELECT 1 FROM student_attendance sa
      WHERE sa.student_id = v_student.student_id
        AND sa.date = v_today
        AND sa.status = 'absent'
    ) THEN
      INSERT INTO student_attendance (student_id, date, status, marked_by, driver_id)
      VALUES (v_student.student_id, v_today, 'present', v_driver_user_id, v_driver_id)
      ON CONFLICT (student_id, date) DO NOTHING;
    END IF;

    -- Grace-window wait event for parent UI (dedupe pending per student/trip).
    -- Wrapped defensively: driver_wait_events id column types vary across
    -- environments, and a mismatch here must never abort the trigger.
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM driver_wait_events dwe
        WHERE dwe.student_id::text = v_student.student_id::text
          AND dwe.trip_session_id::text = v_trip_session_id::text
          AND dwe.outcome = 'pending'
      ) THEN
        INSERT INTO driver_wait_events (
          trip_session_id,
          student_id,
          driver_id,
          timer_duration_seconds,
          outcome,
          parent_notified
        ) VALUES (
          v_trip_session_id::text,
          v_student.student_id::text,
          v_driver_id::text,
          120,
          'pending',
          FALSE
        );
      END IF;
    EXCEPTION
      WHEN OTHERS THEN
        PERFORM proximity_log_debug(v_driver_id, 'wait_event_insert_skipped', SQLERRM,
          jsonb_build_object('student_id', v_student.student_id));
    END;

    v_arrival_title := 'Your cab has arrived';
    v_arrival_message := format(
      'Your cab has arrived. %s is auto-marked as picked up — mark absent if %s is absent. Cab waits 2 minutes.',
      v_student.student_name,
      v_student.student_name
    );

    INSERT INTO notifications (user_id, type, title, message, is_read)
    VALUES (v_student.parent_user_id, 'driver_arrived', v_arrival_title, v_arrival_message, FALSE);

    PERFORM proximity_enqueue_push(
      v_student.parent_token,
      v_arrival_title,
      v_arrival_message,
      v_student.parent_user_id,
      jsonb_build_object(
        'type', 'driver_arrived',
        'studentId', v_student.student_id,
        'studentName', v_student.student_name,
        'tripSessionId', v_trip_session_id,
        'waitSeconds', 120
      )
    );

    -- Driver override notification (optional confirm / mark absent)
    PERFORM proximity_enqueue_push(
      v_driver_token,
      v_student.student_name || ' auto-marked Picked Up',
      'Tap to change to Absent if not present.',
      v_driver_user_id,
      jsonb_build_object(
        'type', 'geofence_pickup',
        'studentId', v_student.student_id,
        'studentName', v_student.student_name,
        'tripSessionId', v_trip_session_id,
        'parentUserId', v_student.parent_user_id,
        'driverId', v_driver_id
      )
    );

    PERFORM proximity_log_debug(
      v_driver_id,
      'geofence_prompt_sent',
      'ok',
      jsonb_build_object(
        'student_id', v_student.student_id,
        'student_name', v_student.student_name,
        'dist_m', round(v_dist_km * 1000)
      )
    );
  END LOOP;

  IF v_any_inside_geofence THEN
    RETURN NEW;
  END IF;

  -- ── ETA approaching (10 / 5 min) for next pending student only ──
  SELECT
    ts_row.student_id,
    s.name AS student_name,
    s.user_id AS parent_user_id,
    s.notification_token AS parent_token,
    COALESCE(ts_row.pickup_latitude, s.pickup_latitude) AS pickup_latitude,
    COALESCE(ts_row.pickup_longitude, s.pickup_longitude) AS pickup_longitude
  INTO v_student
  FROM trip_students ts_row
  JOIN students s ON s.student_id = ts_row.student_id
  WHERE ts_row.trip_session_id = v_trip_session_id
    AND ts_row.pickup_status NOT IN ('picked_up', 'absent', 'cancelled')
    AND COALESCE(ts_row.pickup_latitude, s.pickup_latitude) IS NOT NULL
    AND COALESCE(ts_row.pickup_longitude, s.pickup_longitude) IS NOT NULL
  ORDER BY COALESCE(ts_row.pickup_order, 999), ts_row.student_id
  LIMIT 1;

  IF v_student.student_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_dist_km := calculate_distance_km(
    v_lat, v_lng,
    v_student.pickup_latitude, v_student.pickup_longitude
  );

  IF v_dist_km IS NULL OR v_dist_km <= 0 THEN
    RETURN NEW;
  END IF;

  -- Road distance factor + speed estimate (mirrors driver app background ETA path)
  v_dist_km := v_dist_km * 1.4;
  v_eta_minutes := GREATEST(1, ROUND((v_dist_km / v_avg_speed_kmh) * 60)::INT);

  v_applicable_threshold := CASE
    WHEN v_eta_minutes <= 2 THEN 2
    WHEN v_eta_minutes <= 5 THEN 5
    WHEN v_eta_minutes <= 10 THEN 10
    ELSE NULL
  END;

  IF v_applicable_threshold IS NULL THEN
    RETURN NEW;
  END IF;

  v_approach_title := format('Cab arriving in %s min', v_applicable_threshold);
  v_approach_message := format(
    'Your cab will arrive in %s minutes. %s will be auto-marked as picked up — mark absent if %s is not present.',
    v_applicable_threshold,
    v_student.student_name,
    v_student.student_name
  );

  SELECT COUNT(*)
    INTO v_recent_count
  FROM notifications n
  WHERE n.user_id = v_student.parent_user_id
    AND n.type = 'driver_approaching'
    AND n.title = v_approach_title
    AND n.created_at >= NOW() - interval '12 hours';

  IF v_recent_count > 0 THEN
    PERFORM proximity_log_debug(
      v_driver_id,
      'eta_blocked_by_trigger',
      'already_sent',
      jsonb_build_object('student_id', v_student.student_id, 'threshold', v_applicable_threshold)
    );
    RETURN NEW;
  END IF;

  IF NOT proximity_claim_alert(
    v_driver_id,
    format('pickup_eta:%s:%s:%s', v_trip_session_id, v_student.student_id, v_applicable_threshold)
  ) THEN
    RETURN NEW;
  END IF;

  BEGIN
    INSERT INTO notifications (user_id, type, title, message, is_read)
    VALUES (v_student.parent_user_id, 'driver_approaching', v_approach_title, v_approach_message, FALSE);
  EXCEPTION
    WHEN OTHERS THEN
      PERFORM proximity_log_debug(v_driver_id, 'eta_blocked_by_trigger', SQLERRM);
      RETURN NEW;
  END;

  PERFORM proximity_enqueue_push(
    v_student.parent_token,
    v_approach_title,
    v_approach_message,
    v_student.parent_user_id,
    jsonb_build_object(
      'type', 'driver_approaching',
      'studentId', v_student.student_id,
      'studentName', v_student.student_name,
      'etaMinutes', v_applicable_threshold,
      'tripSessionId', v_trip_session_id,
      'driverId', v_driver_id
    )
  );

  PERFORM proximity_log_debug(
    v_driver_id,
    'eta_push_sent',
    'ok',
    jsonb_build_object(
      'student_id', v_student.student_id,
      'eta_minutes', v_eta_minutes,
      'threshold', v_applicable_threshold
    )
  );

  RETURN NEW;

EXCEPTION
  -- Safety net: proximity logic must NEVER abort the driver_locations write.
  -- Any unexpected error is logged (best effort) and the location update commits.
  WHEN OTHERS THEN
    PERFORM proximity_log_debug(NEW.driver_id, 'proximity_uncaught_error', SQLERRM);
    RETURN NEW;
END;
$$;

-- Ensure trigger exists on driver_locations upsert path
DROP TRIGGER IF EXISTS proximity_on_driver_location ON driver_locations;

CREATE TRIGGER proximity_on_driver_location
  AFTER INSERT OR UPDATE OF latitude, longitude, driver_id
  ON driver_locations
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_driver_location_proximity();

COMMENT ON FUNCTION public.handle_driver_location_proximity IS
  'Fires on driver_locations upsert: 10/5/2 min approaching notifications + 150m geofence auto-pickup with arrival push.';

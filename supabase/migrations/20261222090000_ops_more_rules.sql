-- ============================================================================
-- More ops alert rules (phase 6). Run AFTER 20261221180000_ops_alert_report.sql.
--
-- New rules, all starting in shadow:
--   STUDENT_NOT_DROPPED  evening trip ended (or ran too long) with a child not dropped.
--                        Starts at level 2, never closes by itself.
--   DEVICE_OFFLINE       no location from the cab for 3 minutes during a trip.
--   LONG_HALT            cab standing still for 10 minutes during a trip, away from the
--                        school and every child's pickup or drop point.
--   TRIP_NOT_ENDED       trip still running 2 hours after it started.
-- Rules get two new settings: first_level (1 or 2) and auto_resolve.
-- ops_run_alert_checks() is replaced with a version that runs every rule.
-- Additive only.
-- ============================================================================

ALTER TABLE public.ops_alert_rules
  ADD COLUMN IF NOT EXISTS first_level SMALLINT NOT NULL DEFAULT 1 CHECK (first_level BETWEEN 1 AND 2),
  ADD COLUMN IF NOT EXISTS auto_resolve BOOLEAN NOT NULL DEFAULT TRUE;

INSERT INTO public.ops_alert_rules (code, name, description, mode, severity, escalate_after_checks, first_level, auto_resolve, params)
VALUES
  ('STUDENT_NOT_DROPPED', 'Child not dropped',
   'An evening trip ended with a child not marked dropped, absent or cancelled, or is still running long after it started with one. Uses the school''s undropped minutes from auto-trip settings when it has them, otherwise running_minutes here. Starts with the manager and stays open until someone confirms the child is safe.',
   'shadow', 'critical', 3, 2, FALSE, '{"running_minutes": 120}'::jsonb),
  ('DEVICE_OFFLINE', 'Cab not sending location',
   'No location from the cab''s dash cam or driver phone for a set number of minutes during a running trip. Clears when locations come back.',
   'shadow', 'medium', 3, 1, TRUE, '{"silent_minutes": 3}'::jsonb),
  ('LONG_HALT', 'Cab stopped too long',
   'The cab has stayed within moved_m metres for halt_minutes during a running trip, more than stop_radius_m from the school and from every child''s pickup and drop point. Clears when the cab moves.',
   'shadow', 'medium', 3, 1, TRUE, '{"halt_minutes": 10, "moved_m": 75, "stop_radius_m": 150}'::jsonb),
  ('TRIP_NOT_ENDED', 'Trip not ended',
   'A trip is still running hours_after hours after it started. Clears when the trip ends.',
   'shadow', 'medium', 3, 1, TRUE, '{"hours_after": 2}'::jsonb)
ON CONFLICT (code) DO NOTHING;

-- Where each running trip's cab has been standing (for LONG_HALT).
CREATE TABLE IF NOT EXISTS public.ops_trip_motion (
  trip_session_id BIGINT PRIMARY KEY,
  anchor_lat DOUBLE PRECISION NOT NULL,
  anchor_lng DOUBLE PRECISION NOT NULL,
  anchor_since TIMESTAMPTZ NOT NULL,
  seen_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE public.ops_trip_motion ENABLE ROW LEVEL SECURITY;
-- No policies: only the engine (security definer) uses it.

-- Distance in metres between two points (haversine). NULL when a point is missing.
CREATE OR REPLACE FUNCTION public.ops_distance_m(lat1 DOUBLE PRECISION, lng1 DOUBLE PRECISION, lat2 DOUBLE PRECISION, lng2 DOUBLE PRECISION)
RETURNS DOUBLE PRECISION
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN lat1 IS NULL OR lng1 IS NULL OR lat2 IS NULL OR lng2 IS NULL THEN NULL ELSE
    2 * 6371000 * asin(sqrt(
      power(sin(radians(lat2 - lat1) / 2), 2)
      + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2)
    )) END;
$$;

CREATE OR REPLACE FUNCTION public.ops_run_alert_checks()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_rule RECORD;
  v_hit RECORD;
  v_alert public.ops_alerts%ROWTYPE;
  v_opened INTEGER := 0;
  v_escalated INTEGER := 0;
  v_cleared INTEGER := 0;
  v_next_level INTEGER;
  v_assignee UUID;
BEGIN
  CREATE TEMP TABLE IF NOT EXISTS _ops_hits (
    rule_code TEXT, dedupe_key TEXT, title TEXT, details JSONB,
    driver_id BIGINT, school_id BIGINT, trip_session_id BIGINT
  ) ON COMMIT DROP;
  TRUNCATE _ops_hits;

  -- TRIP_NOT_STARTED
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'TRIP_NOT_STARTED' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT 'TRIP_NOT_STARTED',
      format('TRIP_NOT_STARTED:%s:%s:%s:%s', x.driver_id, x.school_id, x.trip_type, v_today),
      format('%s trip not started: %s at %s',
        CASE x.trip_type WHEN 'pickup' THEN 'Morning' ELSE 'Evening' END,
        COALESCE(x.driver_name, 'Driver ' || x.driver_id), COALESCE(x.school_name, 'School ' || x.school_id)),
      jsonb_build_object('trip_type', x.trip_type, 'scheduled_at', x.due_at, 'date', v_today,
        'cab_number', x.cab_number, 'driver_phone', x.driver_phone),
      x.driver_id, x.school_id, NULL
    FROM (
      SELECT s.driver_id::bigint AS driver_id, s.school_id::bigint AS school_id, leg.trip_type,
        ((v_today + leg.t) AT TIME ZONE 'Asia/Kolkata') AS due_at,
        d.name AS driver_name, d.cab_number, d.phone AS driver_phone, sc.name AS school_name
      FROM driver_trip_schedules s
      CROSS JOIN LATERAL (VALUES ('pickup', s.morning_start_time::time), ('drop', s.evening_start_time::time)) AS leg(trip_type, t)
      LEFT JOIN auto_trip_settings st ON st.school_id = s.school_id
      LEFT JOIN drivers d ON d.driver_id = s.driver_id
      LEFT JOIN schools sc ON sc.school_id = s.school_id
      WHERE COALESCE(s.is_active, TRUE)
        AND leg.t IS NOT NULL
        AND extract(isodow FROM v_today)::int = ANY (
          COALESCE(st.run_days::int[],
                   ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_rule.params->'run_days', '[1,2,3,4,5,6]'::jsonb))::int)))
        AND NOT (v_today = ANY (COALESCE(st.holidays, '{}'::date[])))
    ) x
    WHERE v_now >= x.due_at + make_interval(mins => COALESCE((v_rule.params->>'grace_minutes')::int, 15))
      AND v_now <  x.due_at + make_interval(mins => COALESCE((v_rule.params->>'watch_minutes')::int, 120))
      AND NOT EXISTS (
        SELECT 1 FROM trip_sessions t
        WHERE t.driver_id = x.driver_id
          AND t.school_id = x.school_id
          AND t.trip_type = x.trip_type
          AND COALESCE(t.actual_start_time, t.created_at) >= (v_today::timestamp AT TIME ZONE 'Asia/Kolkata')
      );
  END IF;

  -- ROUTE_GEOFENCE_BREACH: still outside, trip still running.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'ROUTE_GEOFENCE_BREACH' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT DISTINCT ON (st.trip_session_id, st.geofence_id)
      'ROUTE_GEOFENCE_BREACH',
      format('ROUTE_GEOFENCE_BREACH:%s:%s', st.trip_session_id, st.geofence_id),
      format('Cab outside %s: %s', COALESCE(a.geofence_name, g.name), COALESCE(a.driver_name, d.name, 'Driver ' || t.driver_id)),
      jsonb_build_object('geofence', COALESCE(a.geofence_name, g.name), 'distance_m', a.distance_m,
        'latitude', a.latitude, 'longitude', a.longitude, 'trip_type', t.trip_type,
        'cab_number', COALESCE(a.cab_number, d.cab_number), 'driver_phone', d.phone, 'exited_at', a.created_at),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM trip_geofence_state st
    JOIN trip_sessions t ON t.trip_session_id = st.trip_session_id
    LEFT JOIN trip_geofences g ON g.geofence_id = st.geofence_id
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN trip_geofence_alerts a
      ON a.trip_session_id = st.trip_session_id AND a.geofence_id = st.geofence_id
    WHERE st.is_outside
      AND t.actual_end_time IS NULL
      AND COALESCE(t.status, '') NOT IN ('completed', 'cancelled', 'ended')
      AND st.updated_at >= v_now - make_interval(hours => COALESCE((v_rule.params->>'lookback_hours')::int, 12))
    ORDER BY st.trip_session_id, st.geofence_id, a.created_at DESC NULLS LAST;
  END IF;


  -- STUDENT_NOT_DROPPED: an evening trip ended with a child not dropped,
  -- or is still running long after it started with a child not dropped.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'STUDENT_NOT_DROPPED' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT 'STUDENT_NOT_DROPPED',
      format('STUDENT_NOT_DROPPED:%s:%s', stu.trip_session_id, stu.student_id),
      format('Child not dropped: %s (%s, %s)', COALESCE(s.name, 'Student ' || stu.student_id),
        COALESCE(d.name, 'Driver ' || t.driver_id), COALESCE(sc.name, 'School ' || t.school_id)),
      jsonb_build_object('student', s.name, 'student_id', stu.student_id, 'trip_type', t.trip_type,
        'trip_ended', t.actual_end_time IS NOT NULL, 'cab_number', d.cab_number, 'driver_phone', d.phone,
        'parent_phone', s.phone_number),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM trip_students stu
    JOIN trip_sessions t ON t.trip_session_id = stu.trip_session_id
    LEFT JOIN students s ON s.student_id = stu.student_id
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN schools sc ON sc.school_id = t.school_id
    LEFT JOIN auto_trip_settings st ON st.school_id = t.school_id
    WHERE t.trip_type = 'drop'
      AND COALESCE(t.actual_start_time, t.created_at) >= (v_today::timestamp AT TIME ZONE 'Asia/Kolkata')
      AND COALESCE(stu.drop_status, '') NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled')
      AND COALESCE(stu.pickup_status, '') NOT IN ('absent', 'cancelled')
      AND (
        t.actual_end_time IS NOT NULL
        OR COALESCE(t.status, '') IN ('completed', 'ended')
        OR v_now >= COALESCE(t.actual_start_time, t.created_at)
             + make_interval(mins => COALESCE(st.undropped_alert_minutes, (v_rule.params->>'running_minutes')::int, 120))
      );
  END IF;

  -- DEVICE_OFFLINE: no location from the cab (dash cam or phone) for N minutes during a trip.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'DEVICE_OFFLINE' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT 'DEVICE_OFFLINE',
      format('DEVICE_OFFLINE:%s', t.trip_session_id),
      format('No location from cab during trip: %s', COALESCE(d.name, 'Driver ' || t.driver_id)),
      jsonb_build_object('last_seen_at', l.last_seen_at, 'trip_type', t.trip_type, 'cab_number', d.cab_number,
        'driver_phone', d.phone, 'tracking_source', l.location_source,
        'minutes_silent', round(extract(epoch FROM (v_now - COALESCE(l.last_seen_at, t.actual_start_time))) / 60)),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM trip_sessions t
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN LATERAL (
      SELECT dl.last_seen_at, dl.location_source FROM driver_locations dl
      WHERE dl.driver_id = t.driver_id ORDER BY dl.last_seen_at DESC NULLS LAST LIMIT 1
    ) l ON TRUE
    WHERE t.actual_end_time IS NULL
      AND COALESCE(t.status, '') NOT IN ('completed', 'cancelled', 'ended')
      AND t.actual_start_time IS NOT NULL
      AND t.actual_start_time >= v_now - interval '12 hours'
      AND v_now - t.actual_start_time >= make_interval(mins => COALESCE((v_rule.params->>'silent_minutes')::int, 3))
      AND (l.last_seen_at IS NULL
           OR l.last_seen_at < v_now - make_interval(mins => COALESCE((v_rule.params->>'silent_minutes')::int, 3)));
  END IF;

  -- LONG_HALT: cab has not moved for N minutes during a trip, away from the school
  -- and every child's pickup or drop point. Stale locations are DEVICE_OFFLINE, not halts.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'LONG_HALT' AND mode <> 'off';
  IF FOUND THEN
    -- Remember where each running trip's cab was first seen standing.
    INSERT INTO ops_trip_motion AS m (trip_session_id, anchor_lat, anchor_lng, anchor_since, seen_at)
    SELECT t.trip_session_id, l.latitude, l.longitude, v_now, v_now
    FROM trip_sessions t
    JOIN LATERAL (
      SELECT dl.latitude, dl.longitude, dl.last_seen_at FROM driver_locations dl
      WHERE dl.driver_id = t.driver_id ORDER BY dl.last_seen_at DESC NULLS LAST LIMIT 1
    ) l ON TRUE
    WHERE t.actual_end_time IS NULL
      AND COALESCE(t.status, '') NOT IN ('completed', 'cancelled', 'ended')
      AND t.actual_start_time >= v_now - interval '12 hours'
      AND l.latitude IS NOT NULL
      AND l.last_seen_at >= v_now - interval '3 minutes'
    ON CONFLICT (trip_session_id) DO UPDATE SET
      anchor_lat = CASE WHEN public.ops_distance_m(m.anchor_lat, m.anchor_lng, EXCLUDED.anchor_lat, EXCLUDED.anchor_lng)
                          > COALESCE((v_rule.params->>'moved_m')::int, 75) THEN EXCLUDED.anchor_lat ELSE m.anchor_lat END,
      anchor_lng = CASE WHEN public.ops_distance_m(m.anchor_lat, m.anchor_lng, EXCLUDED.anchor_lat, EXCLUDED.anchor_lng)
                          > COALESCE((v_rule.params->>'moved_m')::int, 75) THEN EXCLUDED.anchor_lng ELSE m.anchor_lng END,
      anchor_since = CASE WHEN public.ops_distance_m(m.anchor_lat, m.anchor_lng, EXCLUDED.anchor_lat, EXCLUDED.anchor_lng)
                          > COALESCE((v_rule.params->>'moved_m')::int, 75) THEN v_now ELSE m.anchor_since END,
      seen_at = v_now;
    DELETE FROM ops_trip_motion WHERE seen_at < v_now - interval '1 day';

    INSERT INTO _ops_hits
    SELECT 'LONG_HALT',
      format('LONG_HALT:%s:%s', m.trip_session_id, to_char(m.anchor_since, 'YYYYMMDDHH24MI')),
      format('Cab stopped for %s min: %s', round(extract(epoch FROM (v_now - m.anchor_since)) / 60),
        COALESCE(d.name, 'Driver ' || t.driver_id)),
      jsonb_build_object('since', m.anchor_since, 'latitude', m.anchor_lat, 'longitude', m.anchor_lng,
        'trip_type', t.trip_type, 'cab_number', d.cab_number, 'driver_phone', d.phone),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM ops_trip_motion m
    JOIN trip_sessions t ON t.trip_session_id = m.trip_session_id
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN schools sc ON sc.school_id = t.school_id
    WHERE m.seen_at = v_now
      AND t.actual_end_time IS NULL
      AND v_now - m.anchor_since >= make_interval(mins => COALESCE((v_rule.params->>'halt_minutes')::int, 10))
      AND (sc.latitude IS NULL OR public.ops_distance_m(m.anchor_lat, m.anchor_lng, sc.latitude::float8, sc.longitude::float8)
            > COALESCE((v_rule.params->>'stop_radius_m')::int, 150))
      AND NOT EXISTS (
        SELECT 1 FROM trip_students stu
        LEFT JOIN students s ON s.student_id = stu.student_id
        WHERE stu.trip_session_id = m.trip_session_id
          AND (
            public.ops_distance_m(m.anchor_lat, m.anchor_lng,
              COALESCE(stu.pickup_latitude, s.pickup_latitude)::float8, COALESCE(stu.pickup_longitude, s.pickup_longitude)::float8)
              <= COALESCE((v_rule.params->>'stop_radius_m')::int, 150)
            OR public.ops_distance_m(m.anchor_lat, m.anchor_lng,
              COALESCE(stu.drop_latitude, s.drop_latitude)::float8, COALESCE(stu.drop_longitude, s.drop_longitude)::float8)
              <= COALESCE((v_rule.params->>'stop_radius_m')::int, 150)
          )
      );
  END IF;

  -- TRIP_NOT_ENDED: a trip still running N hours after it started.
  SELECT * INTO v_rule FROM ops_alert_rules WHERE code = 'TRIP_NOT_ENDED' AND mode <> 'off';
  IF FOUND THEN
    INSERT INTO _ops_hits
    SELECT 'TRIP_NOT_ENDED',
      format('TRIP_NOT_ENDED:%s', t.trip_session_id),
      format('%s trip still running: %s at %s', CASE t.trip_type WHEN 'pickup' THEN 'Morning' ELSE 'Evening' END,
        COALESCE(d.name, 'Driver ' || t.driver_id), COALESCE(sc.name, 'School ' || t.school_id)),
      jsonb_build_object('started_at', t.actual_start_time,
        'trip_type', t.trip_type, 'cab_number', d.cab_number, 'driver_phone', d.phone),
      t.driver_id::bigint, t.school_id::bigint, t.trip_session_id::bigint
    FROM trip_sessions t
    LEFT JOIN drivers d ON d.driver_id = t.driver_id
    LEFT JOIN schools sc ON sc.school_id = t.school_id
    WHERE t.actual_end_time IS NULL
      AND COALESCE(t.status, '') NOT IN ('completed', 'cancelled', 'ended')
      AND t.actual_start_time IS NOT NULL
      AND t.actual_start_time >= v_now - interval '2 days'
      AND v_now >= t.actual_start_time + make_interval(hours => COALESCE((v_rule.params->>'hours_after')::int, 2));
  END IF;

  -- Open new alerts, count repeats and escalate.
  FOR v_hit IN SELECT * FROM _ops_hits LOOP
    SELECT * INTO v_alert FROM ops_alerts WHERE dedupe_key = v_hit.dedupe_key AND status <> 'resolved';
    IF NOT FOUND THEN
      -- Someone already resolved this exact problem by hand: do not reopen it.
      IF EXISTS (SELECT 1 FROM ops_alerts WHERE dedupe_key = v_hit.dedupe_key AND resolved_by IS NOT NULL) THEN
        CONTINUE;
      END IF;
      INSERT INTO ops_alerts (rule_code, dedupe_key, is_shadow, title, details, driver_id, school_id,
                              trip_session_id, owner_id, assignee_id, level, opened_at, last_seen_at)
      SELECT v_hit.rule_code, v_hit.dedupe_key, r.mode = 'shadow', v_hit.title, v_hit.details,
             v_hit.driver_id, v_hit.school_id, v_hit.trip_session_id,
             ro.owner_id,
             public.ops_alert_assignee(ro.owner_id, r.first_level),
             -- A rule that starts at level 2 goes to management when the owner has no manager.
             CASE WHEN r.first_level = 2 AND public.ops_alert_assignee(ro.owner_id, 2) IS NULL THEN 3 ELSE r.first_level END,
             v_now, v_now
      FROM ops_alert_rules r
      LEFT JOIN route_ownership ro
        ON ro.driver_id = v_hit.driver_id AND ro.school_id = v_hit.school_id AND ro.effective_to IS NULL
      WHERE r.code = v_hit.rule_code
      RETURNING * INTO v_alert;
      INSERT INTO ops_alert_events (alert_id, event, level, assignee_id)
        VALUES (v_alert.id, 'opened', v_alert.level, v_alert.assignee_id);
      v_opened := v_opened + 1;
      CONTINUE;
    END IF;

    UPDATE ops_alerts
      SET checks_seen = checks_seen + 1, checks_at_level = checks_at_level + 1,
          last_seen_at = v_now, details = v_hit.details
      WHERE id = v_alert.id
      RETURNING * INTO v_alert;

    IF v_alert.status = 'open' AND v_alert.level < 3 AND v_alert.checks_at_level >= (
      SELECT escalate_after_checks FROM ops_alert_rules WHERE code = v_alert.rule_code
    ) THEN
      v_next_level := v_alert.level + 1;
      v_assignee := public.ops_alert_assignee(v_alert.owner_id, v_next_level);
      -- No manager above the owner: go straight to management.
      IF v_next_level = 2 AND v_assignee IS NULL THEN
        v_next_level := 3;
      END IF;
      UPDATE ops_alerts
        SET level = v_next_level, assignee_id = v_assignee, checks_at_level = 0, escalated_at = v_now
        WHERE id = v_alert.id;
      INSERT INTO ops_alert_events (alert_id, event, level, assignee_id)
        VALUES (v_alert.id, 'escalated', v_next_level, v_assignee);
      v_escalated := v_escalated + 1;
    END IF;
  END LOOP;

  -- Close alerts whose problem is gone (or whose rule was switched off).
  FOR v_alert IN
    SELECT a.* FROM ops_alerts a
    JOIN ops_alert_rules r ON r.code = a.rule_code
    WHERE a.status <> 'resolved'
      AND NOT EXISTS (SELECT 1 FROM _ops_hits h WHERE h.dedupe_key = a.dedupe_key)
      -- Manual-close rules (a child not dropped) stay open until someone closes them,
      -- unless the rule is switched off.
      AND (r.auto_resolve OR r.mode = 'off')
  LOOP
    UPDATE ops_alerts
      SET status = 'resolved', resolved_at = v_now, resolution = 'Cleared by itself'
      WHERE id = v_alert.id;
    INSERT INTO ops_alert_events (alert_id, event, level, assignee_id, note)
      VALUES (v_alert.id, 'cleared', v_alert.level, v_alert.assignee_id, 'Condition no longer true');
    v_cleared := v_cleared + 1;
  END LOOP;

  RETURN jsonb_build_object('opened', v_opened, 'escalated', v_escalated, 'cleared', v_cleared);
END;
$$;

REVOKE ALL ON FUNCTION public.ops_run_alert_checks() FROM PUBLIC, anon, authenticated;

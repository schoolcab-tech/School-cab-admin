-- Auto trip engine: dashcam cabs start and stop their own trips.
--
-- How it decides:
--   * The schedule picks WHICH trip, the ignition picks WHEN. Each dashcam cab has
--     a daily chain: morning trips in order, then evening trips in order. Only the
--     next trip in a chain can start, so random ignitions during the day do nothing.
--   * Morning, first trip: ignition inside the arm window (scheduled start minus
--     morning_arm_minutes) puts the trip in a quiet "tracking" state. The real trip
--     session (and the parents' "cab has started" push) is created when the cab is
--     about morning_notify_lead_minutes from the first child, or at the scheduled
--     start time, whichever comes first.
--   * Morning, later trips: next ignition after the previous trip ended, or the cab
--     driving out of the school area with the engine still running.
--   * Evening trips with a time: engine on from evening_window_minutes before the
--     time. Evening trips without a time: next ignition after the previous trip ended.
--   * Morning trips end at school once nobody is pending or the cab has stayed
--     school_dwell_seconds. Evening trips end when the last child is dropped. An
--     evening trip never closes quietly with a child not dropped: ops are alerted.
--
-- Safety:
--   * Off unless a school has a row in auto_trip_settings with mode 'trial' or
--     'live'. 'trial' only writes auto_trip_events (what it would have done).
--   * Only vehicles with tracking_source = 'dashcam'. Phone cabs are untouched.
--   * Never starts a trip while the driver already has one running. A trip the
--     driver started or ended by hand always counts.
--
-- Additive only: new tables, new functions, one new cron job, and two
-- ADD COLUMN IF NOT EXISTS (driver_trips.scheduled_time, trip_sessions.driver_trip_id,
-- which the driver app already writes). Existing triggers and functions are untouched.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.auto_trip_settings (
  school_id BIGINT PRIMARY KEY REFERENCES public.schools(school_id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'trial' CHECK (mode IN ('off', 'trial', 'live')),
  run_days SMALLINT[] NOT NULL DEFAULT '{1,2,3,4,5,6}', -- ISO weekday, 1 = Monday
  holidays DATE[] NOT NULL DEFAULT '{}',
  morning_arm_minutes INTEGER NOT NULL DEFAULT 90 CHECK (morning_arm_minutes BETWEEN 10 AND 300),
  morning_notify_lead_minutes INTEGER NOT NULL DEFAULT 15 CHECK (morning_notify_lead_minutes BETWEEN 1 AND 60),
  evening_window_minutes INTEGER NOT NULL DEFAULT 5 CHECK (evening_window_minutes BETWEEN 0 AND 60),
  school_radius_m INTEGER NOT NULL DEFAULT 150 CHECK (school_radius_m BETWEEN 50 AND 1000),
  school_dwell_seconds INTEGER NOT NULL DEFAULT 180 CHECK (school_dwell_seconds BETWEEN 30 AND 1800),
  undropped_alert_minutes INTEGER NOT NULL DEFAULT 120 CHECK (undropped_alert_minutes BETWEEN 15 AND 600),
  timeout_minutes INTEGER NOT NULL DEFAULT 180 CHECK (timeout_minutes BETWEEN 30 AND 720),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID NULL DEFAULT auth.uid()
);

-- Ignition lives in its own table: writing it onto vehicles would fire the
-- vehicle -> driver projection trigger on every engine change.
CREATE TABLE IF NOT EXISTS public.vehicle_ignition_state (
  vehicle_id BIGINT PRIMARY KEY REFERENCES public.vehicles(vehicle_id) ON DELETE CASCADE,
  ignition_on BOOLEAN NOT NULL DEFAULT FALSE,
  on_since TIMESTAMPTZ NULL,
  off_since TIMESTAMPTZ NULL,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.auto_trip_runs (
  run_id BIGSERIAL PRIMARY KEY,
  run_date DATE NOT NULL,
  driver_id BIGINT NOT NULL,
  vehicle_id BIGINT NULL,
  school_id BIGINT NOT NULL,
  leg TEXT NOT NULL CHECK (leg IN ('morning', 'evening')),
  driver_trip_id BIGINT NULL,
  trip_name TEXT NULL,
  chain_pos INTEGER NOT NULL DEFAULT 0,
  scheduled_at TIMESTAMPTZ NULL,
  status TEXT NOT NULL CHECK (status IN ('tracking', 'started', 'manual', 'completed', 'skipped')),
  is_trial BOOLEAN NOT NULL DEFAULT FALSE,
  trip_session_id BIGINT NULL,
  tracking_since TIMESTAMPTZ NULL,
  started_at TIMESTAMPTZ NULL,
  ended_at TIMESTAMPTZ NULL,
  end_reason TEXT NULL,
  school_entered_at TIMESTAMPTZ NULL,
  left_school_at TIMESTAMPTZ NULL,
  flags TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS auto_trip_runs_item_idx
  ON public.auto_trip_runs (run_date, driver_id, school_id, leg, COALESCE(driver_trip_id, 0));
CREATE INDEX IF NOT EXISTS auto_trip_runs_session_idx
  ON public.auto_trip_runs (trip_session_id) WHERE trip_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.auto_trip_events (
  event_id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_date DATE NOT NULL DEFAULT (timezone('Asia/Kolkata', now()))::date,
  vehicle_id BIGINT NULL,
  driver_id BIGINT NULL,
  school_id BIGINT NULL,
  run_id BIGINT NULL,
  trip_session_id BIGINT NULL,
  event_type TEXT NOT NULL,
  is_trial BOOLEAN NOT NULL DEFAULT FALSE,
  message TEXT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS auto_trip_events_day_idx
  ON public.auto_trip_events (event_date, driver_id, created_at DESC);

-- Optional per-trip time. Morning: start time. Evening: dispersal time.
-- Left empty, the first trip of a school uses driver_trip_schedules and later
-- trips start on the next ignition after the previous trip ends.
ALTER TABLE public.driver_trips
  ADD COLUMN IF NOT EXISTS scheduled_time TIME NULL;

-- The driver app already writes this in multi-trip mode; no-op where it exists.
ALTER TABLE public.trip_sessions
  ADD COLUMN IF NOT EXISTS driver_trip_id BIGINT NULL;

-- Same column as migrations/20261002_driver_trips_service_shift.sql, for databases
-- where that file was never applied. NULL keeps today's behaviour (trip runs both legs).
ALTER TABLE public.driver_trips
  ADD COLUMN IF NOT EXISTS service_shift TEXT NULL
  CHECK (service_shift IS NULL OR service_shift IN ('morning', 'evening'));

-- Trip-specific stop order (the driver app reads it). NULL = the school-wide order.
ALTER TABLE public.driver_route_orders
  ADD COLUMN IF NOT EXISTS driver_trip_id BIGINT NULL;

-- ---------------------------------------------------------------------------
-- Access: platform admins manage settings and read the log.
-- Uses public.is_platform_admin() from 20261005_ev_charging_points_admin_access.sql.
-- ---------------------------------------------------------------------------

ALTER TABLE public.auto_trip_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vehicle_ignition_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auto_trip_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auto_trip_events ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auto_trip_settings TO authenticated;
GRANT SELECT ON TABLE public.vehicle_ignition_state TO authenticated;
GRANT SELECT ON TABLE public.auto_trip_runs TO authenticated;
GRANT SELECT ON TABLE public.auto_trip_events TO authenticated;

DROP POLICY IF EXISTS auto_trip_settings_admin ON public.auto_trip_settings;
CREATE POLICY auto_trip_settings_admin ON public.auto_trip_settings
  FOR ALL TO authenticated
  USING (public.is_platform_admin())
  WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS vehicle_ignition_state_admin_read ON public.vehicle_ignition_state;
CREATE POLICY vehicle_ignition_state_admin_read ON public.vehicle_ignition_state
  FOR SELECT TO authenticated
  USING (public.is_platform_admin());

DROP POLICY IF EXISTS auto_trip_runs_admin_read ON public.auto_trip_runs;
CREATE POLICY auto_trip_runs_admin_read ON public.auto_trip_runs
  FOR SELECT TO authenticated
  USING (public.is_platform_admin());

DROP POLICY IF EXISTS auto_trip_events_admin_read ON public.auto_trip_events;
CREATE POLICY auto_trip_events_admin_read ON public.auto_trip_events
  FOR SELECT TO authenticated
  USING (public.is_platform_admin());

-- ---------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_log(
  p_event_type TEXT,
  p_message TEXT,
  p_driver_id BIGINT DEFAULT NULL,
  p_school_id BIGINT DEFAULT NULL,
  p_run_id BIGINT DEFAULT NULL,
  p_trip_session_id BIGINT DEFAULT NULL,
  p_is_trial BOOLEAN DEFAULT FALSE,
  p_detail JSONB DEFAULT '{}'::jsonb,
  p_vehicle_id BIGINT DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO auto_trip_events (
    vehicle_id, driver_id, school_id, run_id, trip_session_id, event_type, is_trial, message, detail
  ) VALUES (
    p_vehicle_id, p_driver_id, p_school_id, p_run_id, p_trip_session_id, p_event_type,
    COALESCE(p_is_trial, FALSE), p_message, COALESCE(p_detail, '{}'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.auto_trip_distance_m(
  p_lat1 DOUBLE PRECISION, p_lng1 DOUBLE PRECISION,
  p_lat2 DOUBLE PRECISION, p_lng2 DOUBLE PRECISION
)
RETURNS DOUBLE PRECISION
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_lat1 IS NULL OR p_lng1 IS NULL OR p_lat2 IS NULL OR p_lng2 IS NULL THEN NULL
    ELSE 2 * 6371000 * asin(sqrt(
      power(sin(radians(p_lat2 - p_lat1) / 2), 2)
      + cos(radians(p_lat1)) * cos(radians(p_lat2)) * power(sin(radians(p_lng2 - p_lng1) / 2), 2)
    ))
  END;
$$;

-- Notify platform admins and the school's admins (in-app notification rows).
CREATE OR REPLACE FUNCTION public.auto_trip_alert_admins(
  p_school_id BIGINT,
  p_type TEXT,
  p_title TEXT,
  p_message TEXT
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO notifications (user_id, type, title, message, is_read)
  SELECT DISTINCT r.user_id, p_type, p_title, p_message, FALSE
  FROM (
    SELECT ur.user_id FROM user_roles ur WHERE ur.role::text IN ('master_admin', 'admin')
    UNION
    SELECT sa.user_id FROM school_admins sa
    WHERE p_school_id IS NOT NULL AND sa.school_id = p_school_id AND COALESCE(sa.is_active, TRUE)
  ) r
  WHERE r.user_id IS NOT NULL;
EXCEPTION
  WHEN OTHERS THEN
    PERFORM auto_trip_log('alert_failed', SQLERRM, NULL, p_school_id, NULL, NULL, FALSE,
      jsonb_build_object('type', p_type, 'title', p_title));
END;
$$;

-- In-app row plus Expo push, the same way the proximity trigger sends.
CREATE OR REPLACE FUNCTION public.auto_trip_notify_user(
  p_user_id UUID,
  p_token TEXT,
  p_type TEXT,
  p_title TEXT,
  p_message TEXT,
  p_data JSONB DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_user_id IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO notifications (user_id, type, title, message, is_read)
  VALUES (p_user_id, p_type, p_title, p_message, FALSE);
  PERFORM proximity_enqueue_push(p_token, p_title, p_message, p_user_id,
    COALESCE(p_data, '{}'::jsonb) || jsonb_build_object('type', p_type));
EXCEPTION
  WHEN OTHERS THEN
    PERFORM auto_trip_log('notify_failed', SQLERRM, NULL, NULL, NULL, NULL, FALSE,
      jsonb_build_object('type', p_type));
END;
$$;

-- ---------------------------------------------------------------------------
-- Ignition, called by the traqcare-sync edge function every 10 seconds.
-- An OFF followed by ON within 30 seconds (stall, restart) counts as still ON.
-- ---------------------------------------------------------------------------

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

  IF p_on = s.ignition_on THEN
    UPDATE vehicle_ignition_state
    SET seen_at = GREATEST(seen_at, v_at)
    WHERE vehicle_id = p_vehicle_id;
    RETURN;
  END IF;

  IF p_on THEN
    IF s.off_since IS NOT NULL AND s.on_since IS NOT NULL AND v_at - s.off_since < c_flap THEN
      UPDATE vehicle_ignition_state
      SET ignition_on = TRUE, off_since = NULL, seen_at = GREATEST(seen_at, v_at)
      WHERE vehicle_id = p_vehicle_id;
    ELSE
      UPDATE vehicle_ignition_state
      SET ignition_on = TRUE, on_since = v_at, off_since = NULL, seen_at = GREATEST(seen_at, v_at)
      WHERE vehicle_id = p_vehicle_id;
      PERFORM auto_trip_log('ignition_on', 'Engine on', v_driver_id, NULL, NULL, NULL, FALSE,
        '{}'::jsonb, p_vehicle_id);
    END IF;
  ELSE
    UPDATE vehicle_ignition_state
    SET ignition_on = FALSE, off_since = v_at, seen_at = GREATEST(seen_at, v_at)
    WHERE vehicle_id = p_vehicle_id;
    PERFORM auto_trip_log('ignition_off', 'Engine off', v_driver_id, NULL, NULL, NULL, FALSE,
      '{}'::jsonb, p_vehicle_id);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_vehicle_ignition(BIGINT, BOOLEAN, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_vehicle_ignition(BIGINT, BOOLEAN, TIMESTAMPTZ) TO service_role;

-- ---------------------------------------------------------------------------
-- A driver's chain of trips for a day, across every school switched on.
-- Mirrors the driver app: driver_trips for the school and shift, else one legacy
-- trip (driver_trip_id NULL) for the whole school.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_chain(p_driver_id BIGINT, p_date DATE)
RETURNS TABLE (
  school_id BIGINT,
  leg TEXT,
  driver_trip_id BIGINT,
  trip_name TEXT,
  chain_pos INTEGER,
  school_pos INTEGER,
  scheduled_at TIMESTAMPTZ,
  mode TEXT,
  morning_arm_minutes INTEGER,
  morning_notify_lead_minutes INTEGER,
  evening_window_minutes INTEGER,
  school_radius_m INTEGER,
  school_dwell_seconds INTEGER,
  undropped_alert_minutes INTEGER,
  timeout_minutes INTEGER,
  school_lat DOUBLE PRECISION,
  school_lng DOUBLE PRECISION
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH sched AS (
    SELECT
      s.school_id::bigint AS school_id,
      s.morning_start_time::time AS m_time,
      s.evening_start_time::time AS e_time,
      st.mode, st.morning_arm_minutes, st.morning_notify_lead_minutes, st.evening_window_minutes,
      st.school_radius_m, st.school_dwell_seconds, st.undropped_alert_minutes, st.timeout_minutes,
      sc.latitude::float8 AS school_lat, sc.longitude::float8 AS school_lng
    FROM driver_trip_schedules s
    JOIN auto_trip_settings st ON st.school_id = s.school_id
    JOIN schools sc ON sc.school_id = s.school_id
    WHERE s.driver_id = p_driver_id
      AND COALESCE(s.is_active, TRUE)
      AND st.mode IN ('trial', 'live')
      AND extract(isodow FROM p_date)::smallint = ANY (st.run_days)
      AND NOT (p_date = ANY (st.holidays))
  ),
  legs AS (
    SELECT sched.*, l.leg,
      CASE l.leg WHEN 'morning' THEN sched.m_time ELSE sched.e_time END AS base_time
    FROM sched CROSS JOIN (VALUES ('morning'), ('evening')) AS l(leg)
  ),
  trips AS (
    SELECT legs.*, dt.driver_trip_id::bigint AS trip_id, dt.trip_name AS trip_label,
      COALESCE(dt.trip_order, 1) AS trip_order, dt.scheduled_time AS own_time
    FROM legs
    JOIN driver_trips dt
      ON dt.driver_id = p_driver_id
     AND dt.school_id = legs.school_id
     AND COALESCE(dt.is_active, TRUE)
     AND (dt.service_shift IS NULL OR dt.service_shift = legs.leg)
  ),
  items AS (
    SELECT t.school_id, t.leg, t.base_time, t.trip_id, t.trip_label, t.trip_order, t.own_time,
      t.mode, t.morning_arm_minutes, t.morning_notify_lead_minutes, t.evening_window_minutes,
      t.school_radius_m, t.school_dwell_seconds, t.undropped_alert_minutes, t.timeout_minutes,
      t.school_lat, t.school_lng
    FROM trips t
    UNION ALL
    SELECT l.school_id, l.leg, l.base_time, NULL::bigint, NULL::text, 1, NULL::time,
      l.mode, l.morning_arm_minutes, l.morning_notify_lead_minutes, l.evening_window_minutes,
      l.school_radius_m, l.school_dwell_seconds, l.undropped_alert_minutes, l.timeout_minutes,
      l.school_lat, l.school_lng
    FROM legs l
    WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.school_id = l.school_id AND t.leg = l.leg)
  ),
  numbered AS (
    SELECT items.*,
      row_number() OVER (PARTITION BY leg, school_id ORDER BY trip_order, trip_id)::int AS s_pos
    FROM items
    WHERE base_time IS NOT NULL
  )
  SELECT
    n.school_id,
    n.leg,
    n.trip_id,
    n.trip_label,
    row_number() OVER (PARTITION BY n.leg ORDER BY n.base_time, n.school_id, n.s_pos)::int,
    n.s_pos,
    CASE
      WHEN n.own_time IS NOT NULL THEN (p_date + n.own_time) AT TIME ZONE 'Asia/Kolkata'
      WHEN n.s_pos = 1 THEN (p_date + n.base_time) AT TIME ZONE 'Asia/Kolkata'
    END,
    n.mode, n.morning_arm_minutes, n.morning_notify_lead_minutes, n.evening_window_minutes,
    n.school_radius_m, n.school_dwell_seconds, n.undropped_alert_minutes, n.timeout_minutes,
    n.school_lat, n.school_lng
  FROM numbered n;
$$;

-- ---------------------------------------------------------------------------
-- Students for one trip, in admin order. Mirrors addStudentsToMorningTrip and
-- createReturnJourney in the driver app: confirmed cycle bookings with a live
-- subscription cycle, limited to the trip's students, minus today's absentees,
-- with coordinates.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_roster(
  p_driver_id BIGINT,
  p_school_id BIGINT,
  p_driver_trip_id BIGINT,
  p_leg TEXT,
  p_date DATE
)
RETURNS TABLE (
  student_id BIGINT,
  stop_order INTEGER,
  student_name TEXT,
  parent_user_id UUID,
  parent_token TEXT,
  pickup_latitude DOUBLE PRECISION,
  pickup_longitude DOUBLE PRECISION,
  drop_latitude DOUBLE PRECISION,
  drop_longitude DOUBLE PRECISION
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH eligible AS (
    SELECT DISTINCT ON (s.student_id)
      s.student_id::bigint AS sid, s.name, s.user_id, s.notification_token,
      s.pickup_latitude::float8 AS plat, s.pickup_longitude::float8 AS plng,
      s.drop_latitude::float8 AS dlat, s.drop_longitude::float8 AS dlng
    FROM bookings b
    JOIN students s ON s.student_id = b.student_id
    WHERE b.driver_id = p_driver_id
      AND b.school_id = p_school_id
      AND b.status = 'confirmed'
      AND b.subscription_model = 'cycle'
      AND EXISTS (
        SELECT 1 FROM subscription_cycles c
        WHERE c.booking_id = b.booking_id AND c.cycle_end_date::date >= p_date
      )
      AND (
        p_driver_trip_id IS NULL
        OR EXISTS (
          SELECT 1 FROM driver_trip_students dts
          WHERE dts.driver_trip_id = p_driver_trip_id
            AND dts.student_id = s.student_id
            AND COALESCE(dts.is_active, TRUE)
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM student_attendance a
        WHERE a.student_id = s.student_id AND a.date = p_date AND a.status = 'absent'
      )
      AND s.pickup_latitude IS NOT NULL
      AND s.pickup_longitude IS NOT NULL
      AND (p_leg = 'evening' OR (s.drop_latitude IS NOT NULL AND s.drop_longitude IS NOT NULL))
    ORDER BY s.student_id
  ),
  trip_orders AS (
    SELECT o.student_id::bigint AS sid, o.pickup_order, o.drop_order
    FROM driver_route_orders o
    WHERE p_driver_trip_id IS NOT NULL
      AND o.driver_trip_id = p_driver_trip_id
      AND COALESCE(o.is_active, TRUE)
  ),
  global_orders AS (
    SELECT DISTINCT ON (o.student_id) o.student_id::bigint AS sid, o.pickup_order, o.drop_order
    FROM driver_route_orders o
    WHERE o.driver_id = p_driver_id
      AND o.school_id = p_school_id
      AND COALESCE(o.is_active, TRUE)
      AND (p_driver_trip_id IS NULL OR o.driver_trip_id IS NULL)
    ORDER BY o.student_id, o.driver_trip_id NULLS FIRST
  ),
  orders AS (
    SELECT * FROM trip_orders
    UNION ALL
    SELECT * FROM global_orders WHERE NOT EXISTS (SELECT 1 FROM trip_orders)
  ),
  ranked AS (
    SELECT e.*,
      CASE WHEN p_leg = 'morning' THEN o.pickup_order ELSE o.drop_order END AS configured,
      row_number() OVER (
        ORDER BY COALESCE(CASE WHEN p_leg = 'morning' THEN o.pickup_order ELSE o.drop_order END, 999), e.name, e.sid
      )::int AS position
    FROM eligible e
    LEFT JOIN orders o ON o.sid = e.sid
  )
  SELECT sid, COALESCE(configured, position), name, user_id, notification_token,
    plat, plng, dlat, dlng
  FROM ranked
  ORDER BY COALESCE(configured, position), name;
$$;

-- ---------------------------------------------------------------------------
-- Start: create the trip session and its students exactly like the app does.
-- Returns NULL (and creates nothing) when no student is riding today.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_start_session(p_run_id BIGINT)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r auto_trip_runs%ROWTYPE;
  sc RECORD;
  loc RECORD;
  d RECORD;
  v_count INTEGER;
  v_session BIGINT;
  v_route JSONB;
  v_student RECORD;
BEGIN
  SELECT * INTO r FROM auto_trip_runs WHERE run_id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT count(*) INTO v_count
  FROM auto_trip_roster(r.driver_id, r.school_id, r.driver_trip_id, r.leg, r.run_date);
  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT school_id, name, address, latitude, longitude INTO sc FROM schools WHERE school_id = r.school_id;
  SELECT latitude, longitude INTO loc FROM driver_locations WHERE driver_id = r.driver_id;
  SELECT driver_id, user_id, name, notification_token INTO d FROM drivers WHERE driver_id = r.driver_id;

  v_route := jsonb_build_object(
    'school', jsonb_build_object(
      'name', sc.name, 'address', sc.address, 'latitude', sc.latitude, 'longitude', sc.longitude
    ),
    'auto_started', TRUE
  );
  IF r.leg = 'morning' THEN
    v_route := v_route || jsonb_build_object(
      'start_location',
      CASE WHEN loc.latitude IS NOT NULL
        THEN jsonb_build_object('latitude', loc.latitude, 'longitude', loc.longitude) END
    );
  ELSE
    v_route := v_route || jsonb_build_object('student_count', v_count, 'type', 'return_journey');
  END IF;

  INSERT INTO trip_sessions (
    driver_id, school_id, trip_type, start_latitude, start_longitude, route_data, status,
    actual_start_time, scheduled_start_time, created_at, updated_at,
    is_return_journey, total_students, students_dropped, notes, driver_trip_id
  ) VALUES (
    r.driver_id, r.school_id,
    CASE r.leg WHEN 'morning' THEN 'pickup' ELSE 'drop' END,
    loc.latitude, loc.longitude, v_route, 'started',
    now(), COALESCE(r.scheduled_at, now()), now(), now(),
    CASE WHEN r.leg = 'evening' THEN TRUE END,
    v_count,
    CASE WHEN r.leg = 'evening' THEN 0 END,
    'Started automatically from the dashcam ignition.',
    r.driver_trip_id
  )
  RETURNING trip_session_id INTO v_session;

  IF r.leg = 'morning' THEN
    INSERT INTO trip_students (
      trip_session_id, student_id, pickup_status, pickup_order,
      pickup_latitude, pickup_longitude, drop_latitude, drop_longitude, created_at, updated_at
    )
    SELECT v_session, x.student_id, 'scheduled', x.stop_order,
      x.pickup_latitude, x.pickup_longitude, x.drop_latitude, x.drop_longitude, now(), now()
    FROM auto_trip_roster(r.driver_id, r.school_id, r.driver_trip_id, r.leg, r.run_date) x;
  ELSE
    -- Return journey: home (pickup coordinates) is the drop point, as in the app.
    INSERT INTO trip_students (
      trip_session_id, student_id, drop_status, drop_order,
      drop_latitude, drop_longitude, created_at, updated_at
    )
    SELECT v_session, x.student_id, 'scheduled', x.stop_order,
      x.pickup_latitude, x.pickup_longitude, now(), now()
    FROM auto_trip_roster(r.driver_id, r.school_id, r.driver_trip_id, r.leg, r.run_date) x;

    BEGIN
      PERFORM calculate_return_route(v_session, sc.latitude, sc.longitude);
    EXCEPTION
      WHEN OTHERS THEN
        NULL; -- optional, same as the app
    END;
  END IF;

  FOR v_student IN
    SELECT * FROM auto_trip_roster(r.driver_id, r.school_id, r.driver_trip_id, r.leg, r.run_date)
  LOOP
    IF r.leg = 'morning' THEN
      PERFORM auto_trip_notify_user(
        v_student.parent_user_id, v_student.parent_token, 'trip_start',
        'Your cab has started',
        format('%s''s cab is on its way. You can track it live now.', v_student.student_name),
        jsonb_build_object('tripSessionId', v_session, 'studentId', v_student.student_id,
          'schoolId', r.school_id, 'driverId', r.driver_id, 'tripStatus', 'started', 'auto', TRUE)
      );
    ELSE
      PERFORM auto_trip_notify_user(
        v_student.parent_user_id, v_student.parent_token, 'return_journey_start',
        'Cab has left school',
        format('%s is on the way home. You can track the cab live now.', v_student.student_name),
        jsonb_build_object('tripSessionId', v_session, 'studentId', v_student.student_id,
          'schoolId', r.school_id, 'driverId', r.driver_id, 'tripStatus', 'return_journey', 'auto', TRUE)
      );
    END IF;
  END LOOP;

  PERFORM auto_trip_notify_user(
    d.user_id, d.notification_token, 'auto_trip_started',
    'Trip started automatically',
    format('Your %s trip to %s has started. Open the app to see your students.',
      r.leg, COALESCE(sc.name, 'school')),
    jsonb_build_object('tripSessionId', v_session, 'driverId', r.driver_id)
  );

  RETURN v_session;
END;
$$;

-- ---------------------------------------------------------------------------
-- End a running session (live mode only).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_end_session(p_run_id BIGINT, p_reason TEXT)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r auto_trip_runs%ROWTYPE;
  loc RECORD;
  d RECORD;
  sc RECORD;
  v_row RECORD;
  v_updated INTEGER;
BEGIN
  SELECT * INTO r FROM auto_trip_runs WHERE run_id = p_run_id FOR UPDATE;
  IF NOT FOUND OR r.trip_session_id IS NULL THEN
    RETURN;
  END IF;

  SELECT latitude, longitude INTO loc FROM driver_locations WHERE driver_id = r.driver_id;
  SELECT user_id, name, notification_token, cab_number INTO d FROM drivers WHERE driver_id = r.driver_id;
  SELECT name INTO sc FROM schools WHERE school_id = r.school_id;

  UPDATE trip_sessions
  SET status = 'completed',
      actual_end_time = now(),
      updated_at = now(),
      end_latitude = COALESCE(loc.latitude, end_latitude),
      end_longitude = COALESCE(loc.longitude, end_longitude),
      actual_duration_minutes = GREATEST(0, round(extract(epoch FROM now() - COALESCE(actual_start_time, now())) / 60))::int
  WHERE trip_session_id = r.trip_session_id
    AND status IN ('started', 'in_progress');
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  UPDATE auto_trip_runs
  SET status = 'completed', ended_at = now(), end_reason = p_reason, updated_at = now()
  WHERE run_id = p_run_id;

  IF v_updated = 0 THEN
    RETURN;
  END IF;

  PERFORM auto_trip_log('trip_ended', format('Trip ended automatically (%s)', replace(p_reason, '_', ' ')),
    r.driver_id, r.school_id, r.run_id, r.trip_session_id, FALSE,
    jsonb_build_object('reason', p_reason));

  IF r.leg = 'morning' THEN
    FOR v_row IN
      SELECT t.student_id, t.pickup_status, s.name, s.user_id, s.notification_token
      FROM trip_students t JOIN students s ON s.student_id = t.student_id
      WHERE t.trip_session_id = r.trip_session_id
    LOOP
      IF v_row.pickup_status = 'picked_up' THEN
        PERFORM auto_trip_notify_user(v_row.user_id, v_row.notification_token, 'trip_end',
          'Reached school',
          format('%s reached %s at %s.', v_row.name, COALESCE(sc.name, 'school'),
            to_char(now() AT TIME ZONE 'Asia/Kolkata', 'HH12:MI AM')),
          jsonb_build_object('tripSessionId', r.trip_session_id, 'studentId', v_row.student_id));
      ELSIF v_row.pickup_status NOT IN ('absent', 'cancelled') THEN
        PERFORM auto_trip_notify_user(v_row.user_id, v_row.notification_token, 'auto_trip_not_picked',
          'Your child was not marked picked up',
          format('The cab reached school, but %s was not marked picked up. Please contact us if this is wrong.', v_row.name),
          jsonb_build_object('tripSessionId', r.trip_session_id, 'studentId', v_row.student_id));
        PERFORM auto_trip_alert_admins(r.school_id, 'auto_trip_not_picked',
          'Student not picked up',
          format('%s reached school without picking up %s.', COALESCE(d.cab_number, 'A cab'), v_row.name));
      END IF;
    END LOOP;
  ELSIF p_reason = 'timeout' THEN
    IF EXISTS (
      SELECT 1 FROM trip_students t
      WHERE t.trip_session_id = r.trip_session_id
        AND COALESCE(t.drop_status, 'scheduled') NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled')
    ) THEN
      PERFORM auto_trip_alert_admins(r.school_id, 'auto_trip_critical',
        'Evening trip closed with a child not dropped',
        format('%s''s evening trip ran past its time limit and was closed while a child was still not marked dropped. Please call the driver.',
          COALESCE(d.cab_number, 'A cab')));
    END IF;
  END IF;

  PERFORM auto_trip_notify_user(d.user_id, d.notification_token, 'auto_trip_ended',
    'Trip ended automatically',
    CASE r.leg WHEN 'morning' THEN 'You reached school. The trip has been closed.'
      ELSE 'All students are dropped. The trip has been closed.' END,
    jsonb_build_object('tripSessionId', r.trip_session_id, 'driverId', r.driver_id));
END;
$$;

-- ---------------------------------------------------------------------------
-- Watch a running session: decide when it ends and raise safety alerts.
-- In trial mode nothing is changed; the decision is only logged once.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_watch_run(
  p_run_id BIGINT,
  p_school_lat DOUBLE PRECISION,
  p_school_lng DOUBLE PRECISION,
  p_school_radius_m INTEGER,
  p_school_dwell_seconds INTEGER,
  p_undropped_alert_minutes INTEGER,
  p_timeout_minutes INTEGER,
  p_lat DOUBLE PRECISION,
  p_lng DOUBLE PRECISION,
  p_location_fresh BOOLEAN
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r auto_trip_runs%ROWTYPE;
  v_ts_start TIMESTAMPTZ;
  d RECORD;
  v_dist DOUBLE PRECISION;
  v_inside BOOLEAN := FALSE;
  v_away BOOLEAN := FALSE;
  v_pending INTEGER := 0;
  v_reason TEXT;
  v_start TIMESTAMPTZ;
BEGIN
  SELECT * INTO r FROM auto_trip_runs WHERE run_id = p_run_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT cab_number INTO d FROM drivers WHERE driver_id = r.driver_id;

  IF p_location_fresh THEN
    v_dist := auto_trip_distance_m(p_lat, p_lng, p_school_lat, p_school_lng);
    v_inside := v_dist IS NOT NULL AND v_dist <= p_school_radius_m;
    v_away := v_dist IS NOT NULL AND v_dist > p_school_radius_m * 1.5;
  END IF;

  IF r.trip_session_id IS NOT NULL THEN
    SELECT actual_start_time INTO v_ts_start FROM trip_sessions WHERE trip_session_id = r.trip_session_id;
    IF r.leg = 'morning' THEN
      SELECT count(*) INTO v_pending FROM trip_students t
      WHERE t.trip_session_id = r.trip_session_id
        AND COALESCE(t.pickup_status, 'scheduled') NOT IN ('picked_up', 'absent', 'cancelled');
    ELSE
      SELECT count(*) INTO v_pending FROM trip_students t
      WHERE t.trip_session_id = r.trip_session_id
        AND COALESCE(t.drop_status, 'scheduled') NOT IN ('dropped', 'dropped_off', 'absent', 'cancelled');
    END IF;
  END IF;
  v_start := COALESCE(v_ts_start, r.started_at, now());

  -- Remember school arrivals and departures (dwell and "came back" checks).
  IF v_inside THEN
    IF r.school_entered_at IS NULL THEN
      UPDATE auto_trip_runs SET school_entered_at = now(), updated_at = now() WHERE run_id = r.run_id;
      r.school_entered_at := now();
    END IF;
  ELSIF p_location_fresh AND r.school_entered_at IS NOT NULL THEN
    UPDATE auto_trip_runs SET school_entered_at = NULL, updated_at = now() WHERE run_id = r.run_id;
    r.school_entered_at := NULL;
  END IF;
  IF v_away AND r.left_school_at IS NULL THEN
    UPDATE auto_trip_runs SET left_school_at = now(), updated_at = now() WHERE run_id = r.run_id;
    r.left_school_at := now();
  END IF;

  v_reason := NULL;
  IF r.leg = 'morning' THEN
    IF v_inside AND r.trip_session_id IS NOT NULL AND v_pending = 0 THEN
      v_reason := 'reached_school';
    ELSIF v_inside AND now() - r.school_entered_at >= make_interval(secs => p_school_dwell_seconds) THEN
      v_reason := 'reached_school';
    END IF;
  ELSE
    IF r.trip_session_id IS NOT NULL AND v_pending = 0 THEN
      v_reason := 'all_dropped';
    ELSIF r.trip_session_id IS NULL AND v_inside AND r.left_school_at IS NOT NULL THEN
      -- Trial without a real session: back at school is our best guess for "done".
      v_reason := 'back_at_school';
    END IF;

    IF v_reason IS NULL AND r.trip_session_id IS NOT NULL AND v_pending > 0 THEN
      IF v_inside AND r.left_school_at IS NOT NULL AND NOT ('alert_back_at_school' = ANY (r.flags)) THEN
        UPDATE auto_trip_runs SET flags = array_append(flags, 'alert_back_at_school'), updated_at = now()
        WHERE run_id = r.run_id;
        PERFORM auto_trip_log('safety_alert', 'Cab came back to school with a child not dropped',
          r.driver_id, r.school_id, r.run_id, r.trip_session_id, r.is_trial,
          jsonb_build_object('pending', v_pending));
        IF NOT r.is_trial THEN
          PERFORM auto_trip_alert_admins(r.school_id, 'auto_trip_critical',
            'Child not dropped',
            format('%s is back at school but %s child(ren) are not marked dropped. Please call the driver now.',
              COALESCE(d.cab_number, 'A cab'), v_pending));
        END IF;
      END IF;
      IF now() - v_start >= make_interval(mins => p_undropped_alert_minutes)
         AND NOT ('alert_undropped' = ANY (r.flags)) THEN
        UPDATE auto_trip_runs SET flags = array_append(flags, 'alert_undropped'), updated_at = now()
        WHERE run_id = r.run_id;
        PERFORM auto_trip_log('safety_alert', 'Evening trip running long with a child not dropped',
          r.driver_id, r.school_id, r.run_id, r.trip_session_id, r.is_trial,
          jsonb_build_object('pending', v_pending));
        IF NOT r.is_trial THEN
          PERFORM auto_trip_alert_admins(r.school_id, 'auto_trip_critical',
            'Child not dropped',
            format('%s has been on its evening trip for over %s minutes with %s child(ren) not marked dropped.',
              COALESCE(d.cab_number, 'A cab'), p_undropped_alert_minutes, v_pending));
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_reason IS NULL AND now() - v_start >= make_interval(mins => p_timeout_minutes) THEN
    v_reason := 'timeout';
  END IF;

  IF v_reason IS NULL THEN
    RETURN;
  END IF;

  IF NOT r.is_trial AND r.trip_session_id IS NOT NULL THEN
    PERFORM auto_trip_end_session(r.run_id, v_reason);
  ELSIF r.trip_session_id IS NULL THEN
    -- Trial run with no real trip: close the simulated run so the chain moves on.
    UPDATE auto_trip_runs
    SET status = 'completed', ended_at = now(), end_reason = v_reason, updated_at = now()
    WHERE run_id = r.run_id;
    PERFORM auto_trip_log('would_end', format('Would end the trip now (%s)', replace(v_reason, '_', ' ')),
      r.driver_id, r.school_id, r.run_id, NULL, TRUE, jsonb_build_object('reason', v_reason));
  ELSIF NOT ('would_end' = ANY (r.flags)) THEN
    -- Trial with the driver's own trip running: log once, change nothing.
    UPDATE auto_trip_runs SET flags = array_append(flags, 'would_end'), updated_at = now()
    WHERE run_id = r.run_id;
    PERFORM auto_trip_log('would_end', format('Would end the trip now (%s)', replace(v_reason, '_', ' ')),
      r.driver_id, r.school_id, r.run_id, r.trip_session_id, TRUE,
      jsonb_build_object('reason', v_reason, 'pending', v_pending));
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- One vehicle, one tick.
-- ---------------------------------------------------------------------------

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
                > it.school_radius_m * 1.5 THEN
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

-- ---------------------------------------------------------------------------
-- Entry point, run by Supabase Cron every 20 seconds.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.auto_trip_tick()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v RECORD;
  v_count INTEGER := 0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('auto_trip_tick')) THEN
    RETURN 0;
  END IF;

  -- Nothing to do until at least one school is switched on.
  IF NOT EXISTS (SELECT 1 FROM auto_trip_settings WHERE mode IN ('trial', 'live')) THEN
    RETURN 0;
  END IF;

  FOR v IN
    SELECT vehicle_id, driver_id
    FROM vehicles
    WHERE tracking_source = 'dashcam'
      AND driver_id IS NOT NULL
      AND deleted_at IS NULL
  LOOP
    BEGIN
      PERFORM auto_trip_process_vehicle(v.vehicle_id, v.driver_id);
      v_count := v_count + 1;
    EXCEPTION
      WHEN OTHERS THEN
        PERFORM auto_trip_log('engine_error', SQLERRM, v.driver_id, NULL, NULL, NULL, FALSE,
          '{}'::jsonb, v.vehicle_id);
    END;
  END LOOP;

  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.auto_trip_tick() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_process_vehicle(BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_watch_run(BIGINT, DOUBLE PRECISION, DOUBLE PRECISION, INTEGER, INTEGER, INTEGER, INTEGER, DOUBLE PRECISION, DOUBLE PRECISION, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_start_session(BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_end_session(BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_roster(BIGINT, BIGINT, BIGINT, TEXT, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_chain(BIGINT, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_alert_admins(BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_notify_user(UUID, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.auto_trip_log(TEXT, TEXT, BIGINT, BIGINT, BIGINT, BIGINT, BOOLEAN, JSONB, BIGINT) FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'auto-trip-engine') THEN
    PERFORM cron.unschedule('auto-trip-engine');
  END IF;
END;
$$;

SELECT cron.schedule('auto-trip-engine', '20 seconds', $$SELECT public.auto_trip_tick();$$);

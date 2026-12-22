-- ============================================================================
-- App insights: how many parents use the app, the live map, the phone camera
-- stream and the dashcam stream, plus how well the service itself is running.
--
-- Where the numbers come from (no parent app release needed):
--   App use      signed-in app sessions (auth.sessions) and live connections,
--                read every few minutes by a cron job. One row per parent per day.
--   Live map     the map screen holds a live subscription to its cab's row in
--                driver_locations while a trip is running. A cron job looks at
--                the open subscriptions once a minute.
--   Streams      the livekit-token and vehicle-dashcam-player edge functions
--                record a view each time they let a parent in.
--
-- Counting starts when this file is run. Nothing was recorded before that, so
-- earlier days cannot be filled in. "Last opened" does work for the past.
--
-- Additive only: no existing table, policy or function is changed.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Tables. Row level security is on with no policies: they are read and written
-- only through the functions below.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.parent_app_events (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('map', 'phone_stream', 'dashcam_stream')),
  ok BOOLEAN NOT NULL DEFAULT TRUE,   -- FALSE: the parent tried, the camera did not open
  driver_id BIGINT NULL,
  student_id BIGINT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS parent_app_events_started_idx
  ON public.parent_app_events (started_at);
CREATE INDEX IF NOT EXISTS parent_app_events_user_idx
  ON public.parent_app_events (user_id, event, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS public.parent_app_active_days (
  user_id UUID NOT NULL,
  day DATE NOT NULL,                  -- India date
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS parent_app_active_days_day_idx
  ON public.parent_app_active_days (day);

-- One row: when counting began and whether the cron jobs are healthy.
CREATE TABLE IF NOT EXISTS public.parent_app_tracking_status (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  map_checked_at TIMESTAMPTZ NULL,
  map_error TEXT NULL,
  sessions_checked_at TIMESTAMPTZ NULL,
  sessions_error TEXT NULL
);
INSERT INTO public.parent_app_tracking_status (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.parent_app_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parent_app_active_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.parent_app_tracking_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.parent_app_events, public.parent_app_active_days,
  public.parent_app_tracking_status FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- Recording
-- ---------------------------------------------------------------------------

-- Records one view, or stretches the current one if the same parent was on the
-- same thing within the last 5 minutes (reconnects, the once-a-minute map check).
CREATE OR REPLACE FUNCTION public.parent_app_record_event(
  p_user_id UUID,
  p_event TEXT,
  p_driver_id BIGINT DEFAULT NULL,
  p_student_id BIGINT DEFAULT NULL,
  p_ok BOOLEAN DEFAULT TRUE
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE parent_app_events SET last_seen_at = now()
  WHERE id = (
    SELECT e.id FROM parent_app_events e
    WHERE e.user_id = p_user_id AND e.event = p_event AND e.ok = p_ok
      AND e.driver_id IS NOT DISTINCT FROM p_driver_id
      AND e.last_seen_at > now() - INTERVAL '5 minutes'
    ORDER BY e.last_seen_at DESC LIMIT 1
  );
  IF NOT FOUND THEN
    INSERT INTO parent_app_events (user_id, event, ok, driver_id, student_id)
    VALUES (p_user_id, p_event, p_ok, p_driver_id, p_student_id);
  END IF;

  INSERT INTO parent_app_active_days (user_id, day)
  VALUES (p_user_id, (now() AT TIME ZONE 'Asia/Kolkata')::date)
  ON CONFLICT (user_id, day) DO UPDATE SET last_seen_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.parent_app_record_event(UUID, TEXT, BIGINT, BIGINT, BOOLEAN)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.parent_app_record_event(UUID, TEXT, BIGINT, BIGINT, BOOLEAN)
  TO service_role;

-- Every minute: which parents have the live map open right now.
CREATE OR REPLACE FUNCTION public.parent_app_check_maps()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v RECORD;
BEGIN
  FOR v IN
    SELECT DISTINCT x.user_id, x.driver_id
    FROM (
      SELECT (s.claims ->> 'sub')::uuid AS user_id,
             (to_jsonb(s.filters) -> 0 ->> 'value')::bigint AS driver_id
      FROM realtime.subscription s
      WHERE s.entity = 'public.driver_locations'::regclass
        AND s.claims ->> 'sub' IS NOT NULL
        AND to_jsonb(s.filters) -> 0 ->> 'column_name' = 'driver_id'
        AND to_jsonb(s.filters) -> 0 ->> 'value' ~ '^\d+$'
    ) x
    -- Drivers and staff listen to the same table: keep parents only.
    WHERE EXISTS (SELECT 1 FROM students st WHERE st.user_id = x.user_id AND st.deleted_at IS NULL)
  LOOP
    PERFORM parent_app_record_event(v.user_id, 'map', v.driver_id);
  END LOOP;
  UPDATE parent_app_tracking_status SET map_checked_at = now(), map_error = NULL WHERE id = 1;
EXCEPTION WHEN OTHERS THEN
  UPDATE parent_app_tracking_status SET map_error = SQLERRM WHERE id = 1;
END;
$$;

-- Every 10 minutes: which parents used the app today. The app renews its
-- session while it is open, so the renewal time is when it was last in use.
CREATE OR REPLACE FUNCTION public.parent_app_check_sessions()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO parent_app_active_days AS d (user_id, day, first_seen_at, last_seen_at)
  SELECT x.user_id, (x.seen_at AT TIME ZONE 'Asia/Kolkata')::date, MIN(x.seen_at), MAX(x.seen_at)
  FROM (
    SELECT s.user_id, COALESCE(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) AS seen_at
    FROM auth.sessions s
  ) x
  WHERE x.seen_at >= GREATEST(
      now() - INTERVAL '2 days',
      (SELECT t.started_at FROM parent_app_tracking_status t WHERE t.id = 1))
    AND EXISTS (SELECT 1 FROM students st WHERE st.user_id = x.user_id AND st.deleted_at IS NULL)
  GROUP BY 1, 2
  ON CONFLICT (user_id, day) DO UPDATE
    SET first_seen_at = LEAST(d.first_seen_at, EXCLUDED.first_seen_at),
        last_seen_at = GREATEST(d.last_seen_at, EXCLUDED.last_seen_at);
  UPDATE parent_app_tracking_status SET sessions_checked_at = now(), sessions_error = NULL WHERE id = 1;
EXCEPTION WHEN OTHERS THEN
  UPDATE parent_app_tracking_status SET sessions_error = SQLERRM WHERE id = 1;
END;
$$;

REVOKE ALL ON FUNCTION public.parent_app_check_maps() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.parent_app_check_sessions() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Report 1: parent app usage
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.parent_app_usage_report(p_from DATE, p_to DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_from TIMESTAMPTZ := (p_from::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_to TIMESTAMPTZ := ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_result JSONB;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only admins can see app insights';
  END IF;
  IF p_to < p_from OR p_to - p_from > 92 THEN
    RAISE EXCEPTION 'Choose a range of up to 3 months';
  END IF;

  WITH kids AS (
    SELECT s.student_id, s.user_id, s.school_id, s.name, s.phone_number,
      COALESCE(btrim(s.notification_token), '') <> '' AS has_token,
      b.driver_id
    FROM students s
    LEFT JOIN LATERAL (
      SELECT bk.driver_id FROM bookings bk
      WHERE bk.student_id = s.student_id AND bk.status::text IN ('confirmed', 'in_progress')
      ORDER BY bk.created_at DESC LIMIT 1
    ) b ON TRUE
    WHERE s.deleted_at IS NULL AND s.user_id IS NOT NULL
  ),
  -- What each child's cab lets the parent watch.
  kid_cabs AS (
    SELECT k.*,
      COALESCE(sc.livestream_enabled, FALSE)
        AND COALESCE(v.tracking_source, d.tracking_source) = 'phone' AS can_phone,
      COALESCE(sc.livestream_enabled, FALSE)
        AND COALESCE(v.tracking_source, d.tracking_source) = 'dashcam'
        AND COALESCE(v.parent_dashcam_enabled, FALSE) AS can_dashcam
    FROM kids k
    LEFT JOIN schools sc ON sc.school_id = k.school_id
    LEFT JOIN drivers d ON d.driver_id = k.driver_id
    LEFT JOIN LATERAL (
      SELECT ve.tracking_source, ve.parent_dashcam_enabled FROM vehicles ve
      WHERE ve.driver_id = k.driver_id AND ve.deleted_at IS NULL LIMIT 1
    ) v ON TRUE
  ),
  seen AS (
    SELECT z.user_id, MAX(z.at) AS last_seen
    FROM (
      SELECT s.user_id, COALESCE(s.refreshed_at AT TIME ZONE 'UTC', s.created_at) AS at FROM auth.sessions s
      UNION ALL SELECT u.id, u.last_sign_in_at FROM auth.users u
      UNION ALL SELECT a.user_id, a.last_seen_at FROM parent_app_active_days a
    ) z
    GROUP BY z.user_id
  ),
  parents AS (
    SELECT k.user_id,
      BOOL_OR(k.driver_id IS NOT NULL) AS riding,
      BOOL_OR(k.has_token) AS has_token,
      BOOL_OR(k.can_phone) AS can_phone,
      BOOL_OR(k.can_dashcam) AS can_dashcam,
      MAX(se.last_seen) AS last_seen
    FROM kid_cabs k
    LEFT JOIN seen se ON se.user_id = k.user_id
    GROUP BY k.user_id
  ),
  ev AS (
    SELECT e.*, (e.started_at AT TIME ZONE 'Asia/Kolkata') AS ist
    FROM parent_app_events e
    WHERE e.started_at >= v_from AND e.started_at < v_to
      AND EXISTS (SELECT 1 FROM parents p WHERE p.user_id = e.user_id)
  ),
  act AS (
    SELECT a.user_id, a.day FROM parent_app_active_days a
    WHERE a.day BETWEEN p_from AND p_to
      AND EXISTS (SELECT 1 FROM parents p WHERE p.user_id = a.user_id)
  ),
  used AS (
    SELECT p.user_id, p.riding,
      EXISTS (SELECT 1 FROM act a WHERE a.user_id = p.user_id) AS app,
      EXISTS (SELECT 1 FROM ev e WHERE e.user_id = p.user_id AND e.event = 'map') AS map,
      EXISTS (SELECT 1 FROM ev e WHERE e.user_id = p.user_id AND e.event = 'phone_stream' AND e.ok) AS phone,
      EXISTS (SELECT 1 FROM ev e WHERE e.user_id = p.user_id AND e.event = 'dashcam_stream' AND e.ok) AS dashcam
    FROM parents p
  )
  SELECT jsonb_build_object(
    'tracking', (SELECT to_jsonb(t) - 'id' FROM parent_app_tracking_status t WHERE t.id = 1),
    'totals', (
      SELECT jsonb_build_object(
        'parents', COUNT(*),
        'riding', COUNT(*) FILTER (WHERE riding),
        'can_phone', COUNT(*) FILTER (WHERE can_phone),
        'can_dashcam', COUNT(*) FILTER (WHERE can_dashcam),
        'riding_with_alerts', COUNT(*) FILTER (WHERE riding AND has_token),
        'riding_seen_today', COUNT(*) FILTER (WHERE riding AND (last_seen AT TIME ZONE 'Asia/Kolkata')::date = v_today),
        'riding_seen_7d', COUNT(*) FILTER (WHERE riding AND (last_seen AT TIME ZONE 'Asia/Kolkata')::date > v_today - 7),
        'riding_seen_30d', COUNT(*) FILTER (WHERE riding AND (last_seen AT TIME ZONE 'Asia/Kolkata')::date > v_today - 30),
        'riding_never', COUNT(*) FILTER (WHERE riding AND last_seen IS NULL)
      ) FROM parents
    ),
    'used', (
      SELECT jsonb_build_object(
        'app', COUNT(*) FILTER (WHERE app),
        'riding_app', COUNT(*) FILTER (WHERE app AND riding),
        'map', COUNT(*) FILTER (WHERE map),
        'phone', COUNT(*) FILTER (WHERE phone),
        'dashcam', COUNT(*) FILTER (WHERE dashcam),
        'any_stream', COUNT(*) FILTER (WHERE phone OR dashcam)
      ) FROM used
    ),
    'views', (
      SELECT jsonb_build_object(
        'map', COUNT(*) FILTER (WHERE event = 'map'),
        'phone', COUNT(*) FILTER (WHERE event = 'phone_stream' AND ok),
        'dashcam', COUNT(*) FILTER (WHERE event = 'dashcam_stream' AND ok),
        'dashcam_failed', COUNT(*) FILTER (WHERE event = 'dashcam_stream' AND NOT ok),
        'map_minutes', ROUND((percentile_cont(0.5) WITHIN GROUP (
          ORDER BY EXTRACT(EPOCH FROM (last_seen_at - started_at)) / 60.0)
          FILTER (WHERE event = 'map'))::numeric + 1, 0)
      ) FROM ev
    ),
    'daily', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'day', g.d::date,
        'app', (SELECT COUNT(*) FROM act a WHERE a.day = g.d::date),
        'map', (SELECT COUNT(DISTINCT e.user_id) FROM ev e WHERE e.ist::date = g.d::date AND e.event = 'map'),
        'phone', (SELECT COUNT(DISTINCT e.user_id) FROM ev e WHERE e.ist::date = g.d::date AND e.event = 'phone_stream' AND e.ok),
        'dashcam', (SELECT COUNT(DISTINCT e.user_id) FROM ev e WHERE e.ist::date = g.d::date AND e.event = 'dashcam_stream' AND e.ok)
      ) ORDER BY g.d), '[]'::jsonb)
      FROM generate_series(p_from::timestamp, LEAST(p_to, v_today)::timestamp, INTERVAL '1 day') AS g(d)
    ),
    'hourly', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('hour', h.hour, 'map', h.map, 'stream', h.stream) ORDER BY h.hour), '[]'::jsonb)
      FROM (
        SELECT EXTRACT(HOUR FROM e.ist)::int AS hour,
          COUNT(*) FILTER (WHERE e.event = 'map') AS map,
          COUNT(*) FILTER (WHERE e.event <> 'map' AND e.ok) AS stream
        FROM ev e GROUP BY 1
      ) h
    ),
    'schools', (
      SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.riding DESC, q.school), '[]'::jsonb)
      FROM (
        SELECT sc.name AS school,
          COUNT(DISTINCT k.user_id) AS riding,
          COUNT(DISTINCT k.user_id) FILTER (WHERE u.app) AS app,
          COUNT(DISTINCT k.user_id) FILTER (WHERE u.map) AS map,
          COUNT(DISTINCT k.user_id) FILTER (WHERE u.phone) AS phone,
          COUNT(DISTINCT k.user_id) FILTER (WHERE u.dashcam) AS dashcam
        FROM kids k
        JOIN schools sc ON sc.school_id = k.school_id
        JOIN used u ON u.user_id = k.user_id
        WHERE k.driver_id IS NOT NULL
        GROUP BY sc.school_id, sc.name
      ) q
    ),
    -- Children with a cab whose parent has not opened the app for a week.
    'inactive', (
      SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.last_seen NULLS FIRST, q.student), '[]'::jsonb)
      FROM (
        SELECT k.student_id, k.name AS student, k.phone_number AS phone, sc.name AS school, p.last_seen
        FROM kids k
        JOIN parents p ON p.user_id = k.user_id
        LEFT JOIN schools sc ON sc.school_id = k.school_id
        WHERE k.driver_id IS NOT NULL
          AND (p.last_seen IS NULL OR (p.last_seen AT TIME ZONE 'Asia/Kolkata')::date <= v_today - 7)
        ORDER BY p.last_seen NULLS FIRST, k.name
        LIMIT 500
      ) q
    )
  ) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.parent_app_usage_report(DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.parent_app_usage_report(DATE, DATE) TO authenticated;

-- ---------------------------------------------------------------------------
-- Report 2: how well the service is running. Uses data already stored, so it
-- covers past days too (except camera failures, which start with the tracking).
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.app_performance_report(p_from DATE, p_to DATE)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_from TIMESTAMPTZ := (p_from::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_to TIMESTAMPTZ := ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_today DATE := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_result JSONB;
BEGIN
  IF NOT public.is_platform_admin() THEN
    RAISE EXCEPTION 'Only admins can see app insights';
  END IF;
  IF p_to < p_from OR p_to - p_from > 92 THEN
    RAISE EXCEPTION 'Choose a range of up to 3 months';
  END IF;

  WITH trips AS (
    SELECT t.trip_session_id, t.status, t.driver_id,
      (t.actual_start_time AT TIME ZONE 'Asia/Kolkata')::date AS day,
      -- trip_sessions.scheduled_start_time is often just the start time, so the
      -- planned time comes from the auto trip run.
      r.scheduled_at IS NOT NULL AS has_schedule,
      t.actual_start_time > r.scheduled_at + INTERVAL '10 minutes' AS late,
      (t.trip_type IN ('drop', 'return') OR COALESCE(t.is_return_journey, FALSE)) AS going_home
    FROM trip_sessions t
    LEFT JOIN LATERAL (
      SELECT MIN(ar.scheduled_at) AS scheduled_at FROM auto_trip_runs ar
      WHERE ar.trip_session_id = t.trip_session_id
    ) r ON TRUE
    WHERE t.actual_start_time >= v_from AND t.actual_start_time < v_to
  ),
  rides AS (
    -- Trips home are marked in drop_status, trips to school in pickup_status.
    SELECT CASE
        WHEN x.status IN ('picked_up', 'dropped', 'dropped_off') THEN CASE WHEN x.going_home THEN 'dropped' ELSE 'picked_up' END
        WHEN x.status IN ('absent', 'cancelled') THEN x.status
        ELSE 'unmarked'
      END AS status, COUNT(*) AS n
    FROM (
      SELECT t.going_home, CASE WHEN t.going_home THEN ts.drop_status ELSE ts.pickup_status END AS status
      FROM trip_students ts JOIN trips t ON t.trip_session_id = ts.trip_session_id
      WHERE t.status = 'completed'
    ) x
    GROUP BY 1
  ),
  parent_ids AS (
    SELECT DISTINCT s.user_id FROM students s WHERE s.deleted_at IS NULL AND s.user_id IS NOT NULL
  ),
  notes AS (
    SELECT (n.created_at AT TIME ZONE 'Asia/Kolkata')::date AS day,
      COUNT(*) AS sent, COUNT(*) FILTER (WHERE n.is_read) AS opened
    FROM notifications n JOIN parent_ids p ON p.user_id = n.user_id
    WHERE n.created_at >= v_from AND n.created_at < v_to
    GROUP BY 1
  ),
  live AS (
    SELECT DISTINCT t.driver_id,
      COALESCE(l.last_seen_at > now() - INTERVAL '3 minutes', FALSE) AS fresh
    FROM trip_sessions t
    LEFT JOIN driver_locations l ON l.driver_id = t.driver_id
    WHERE t.status IN ('started', 'in_progress')
      AND t.actual_start_time > now() - INTERVAL '6 hours'
  )
  SELECT jsonb_build_object(
    'now', (
      SELECT jsonb_build_object('running', COUNT(DISTINCT driver_id),
        'live', COUNT(DISTINCT driver_id) FILTER (WHERE fresh)) FROM live
    ),
    'trips', (
      SELECT jsonb_build_object('total', COUNT(*),
        'completed', COUNT(*) FILTER (WHERE status = 'completed'),
        'scheduled', COUNT(*) FILTER (WHERE has_schedule),
        'late', COUNT(*) FILTER (WHERE has_schedule AND late)) FROM trips
    ),
    'rides', (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb) FROM rides),
    'notifications', (
      SELECT jsonb_build_object('sent', COALESCE(SUM(sent), 0), 'opened', COALESCE(SUM(opened), 0)) FROM notes
    ),
    'dashcams', (
      SELECT jsonb_build_object('total', COUNT(*),
        'offline', COUNT(*) FILTER (WHERE v.camera_offline_since IS NOT NULL),
        'parents_allowed', COUNT(*) FILTER (WHERE v.parent_dashcam_enabled))
      FROM vehicles v WHERE v.deleted_at IS NULL AND v.tracking_source = 'dashcam'
    ),
    'dashcam_opens', (
      SELECT jsonb_build_object('ok', COUNT(*) FILTER (WHERE ok), 'failed', COUNT(*) FILTER (WHERE NOT ok))
      FROM parent_app_events
      WHERE event = 'dashcam_stream' AND started_at >= v_from AND started_at < v_to
    ),
    'daily', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'day', g.d::date,
        'completed', (SELECT COUNT(*) FROM trips t WHERE t.day = g.d::date AND t.status = 'completed'),
        'not_completed', (SELECT COUNT(*) FROM trips t WHERE t.day = g.d::date AND t.status IS DISTINCT FROM 'completed'),
        'sent', COALESCE((SELECT n.sent FROM notes n WHERE n.day = g.d::date), 0),
        'opened', COALESCE((SELECT n.opened FROM notes n WHERE n.day = g.d::date), 0),
        'new_students', (SELECT COUNT(*) FROM students s WHERE s.deleted_at IS NULL
          AND s.created_at >= (g.d AT TIME ZONE 'Asia/Kolkata')
          AND s.created_at < ((g.d + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata')),
        'new_bookings', (SELECT COUNT(*) FROM bookings b
          WHERE b.created_at >= (g.d AT TIME ZONE 'Asia/Kolkata')
          AND b.created_at < ((g.d + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata'))
      ) ORDER BY g.d), '[]'::jsonb)
      FROM generate_series(p_from::timestamp, LEAST(p_to, v_today)::timestamp, INTERVAL '1 day') AS g(d)
    ),
    'problems', (
      SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.total DESC, q.name), '[]'::jsonb)
      FROM (
        SELECT r.name, COUNT(*) AS total, COUNT(*) FILTER (WHERE a.status <> 'resolved') AS still_open
        FROM ops_alerts a JOIN ops_alert_rules r ON r.code = a.rule_code
        WHERE a.opened_at >= v_from AND a.opened_at < v_to
          AND a.dedupe_key NOT LIKE 'TEST:%'
        GROUP BY r.code, r.name
      ) q
    )
  ) INTO v_result;
  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.app_performance_report(DATE, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_performance_report(DATE, DATE) TO authenticated;

-- ---------------------------------------------------------------------------
-- Cron. Both jobs read small tables only.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  PERFORM cron.unschedule(jobname) FROM cron.job
  WHERE jobname IN ('parent-app-check-maps', 'parent-app-check-sessions', 'parent-app-cleanup');
END;
$$;

SELECT cron.schedule('parent-app-check-maps', '* * * * *', $$SELECT public.parent_app_check_maps();$$);
SELECT cron.schedule('parent-app-check-sessions', '*/10 * * * *', $$SELECT public.parent_app_check_sessions();$$);
-- Keep a year of history. Runs at 3:10 AM India time.
SELECT cron.schedule('parent-app-cleanup', '40 21 * * *', $$
  DELETE FROM public.parent_app_events WHERE started_at < now() - INTERVAL '1 year';
  DELETE FROM public.parent_app_active_days WHERE day < CURRENT_DATE - 366;
$$);

-- First reading straight away, so the page is not empty.
SELECT public.parent_app_check_sessions();
SELECT public.parent_app_check_maps();

-- What to look for after running this: both *_error columns should be empty.
SELECT * FROM public.parent_app_tracking_status;

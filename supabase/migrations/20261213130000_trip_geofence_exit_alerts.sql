-- Trip geofence exit alerts.
--
-- An admin draws a circle (center + radius) in the admin panel. While a cab is
-- on an active pickup or drop trip, every location write is checked against the
-- active geofences that apply to that trip. When the cab is outside a geofence,
-- one alert row is written for that trip and geofence, and the admin panel
-- shows it. The cab has to come back well inside the circle (90% of the
-- radius) before another exit can alert again, so GPS jitter at the edge does
-- not flood admins.
--
-- Additive only: new tables, new functions and a new trigger. The existing
-- driver_locations triggers (location source, proximity alerts) are untouched,
-- and this trigger swallows its own errors so it can never block a location
-- write.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.trip_geofences (
  geofence_id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  center_latitude DOUBLE PRECISION NOT NULL CHECK (center_latitude BETWEEN -90 AND 90),
  center_longitude DOUBLE PRECISION NOT NULL CHECK (center_longitude BETWEEN -180 AND 180),
  radius_m INTEGER NOT NULL CHECK (radius_m BETWEEN 50 AND 100000),
  -- NULL school_id: applies to every active trip. Otherwise only that school's trips.
  school_id BIGINT NULL REFERENCES public.schools(school_id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID NULL DEFAULT auth.uid(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS trip_geofences_active_idx
  ON public.trip_geofences (is_active) WHERE is_active;

-- Internal state: is this trip's cab currently inside this geofence?
CREATE TABLE IF NOT EXISTS public.trip_geofence_state (
  geofence_id BIGINT NOT NULL REFERENCES public.trip_geofences(geofence_id) ON DELETE CASCADE,
  trip_session_id BIGINT NOT NULL,
  is_outside BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (geofence_id, trip_session_id)
);

CREATE TABLE IF NOT EXISTS public.trip_geofence_alerts (
  alert_id BIGSERIAL PRIMARY KEY,
  geofence_id BIGINT NULL REFERENCES public.trip_geofences(geofence_id) ON DELETE SET NULL,
  geofence_name TEXT NOT NULL,
  radius_m INTEGER NOT NULL,
  trip_session_id BIGINT NOT NULL,
  trip_type TEXT NULL,
  school_id BIGINT NULL,
  driver_id BIGINT NOT NULL,
  driver_name TEXT NULL,
  cab_number TEXT NULL,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  distance_m INTEGER NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'exit',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  acknowledged_at TIMESTAMPTZ NULL,
  acknowledged_by UUID NULL
);

CREATE INDEX IF NOT EXISTS trip_geofence_alerts_created_idx
  ON public.trip_geofence_alerts (created_at DESC);
CREATE INDEX IF NOT EXISTS trip_geofence_alerts_open_idx
  ON public.trip_geofence_alerts (created_at DESC) WHERE acknowledged_at IS NULL;

-- ---------------------------------------------------------------------------
-- Access: platform admins (admin, master_admin) only.
-- Uses public.is_platform_admin() from 20261005_ev_charging_points_admin_access.sql.
-- ---------------------------------------------------------------------------

ALTER TABLE public.trip_geofences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_geofence_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_geofence_alerts ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trip_geofences TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.trip_geofences_geofence_id_seq TO authenticated;
GRANT SELECT, UPDATE ON TABLE public.trip_geofence_alerts TO authenticated;
-- trip_geofence_state has no policies: only the trigger (security definer) uses it.

DROP POLICY IF EXISTS trip_geofences_admin_manage ON public.trip_geofences;
CREATE POLICY trip_geofences_admin_manage
  ON public.trip_geofences
  FOR ALL
  TO authenticated
  USING (public.is_platform_admin())
  WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS trip_geofence_alerts_admin_read ON public.trip_geofence_alerts;
CREATE POLICY trip_geofence_alerts_admin_read
  ON public.trip_geofence_alerts
  FOR SELECT
  TO authenticated
  USING (public.is_platform_admin());

DROP POLICY IF EXISTS trip_geofence_alerts_admin_ack ON public.trip_geofence_alerts;
CREATE POLICY trip_geofence_alerts_admin_ack
  ON public.trip_geofence_alerts
  FOR UPDATE
  TO authenticated
  USING (public.is_platform_admin())
  WITH CHECK (public.is_platform_admin());

-- Keep updated_at fresh on geofence edits.
CREATE OR REPLACE FUNCTION public.trip_geofences_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trip_geofences_touch_updated_at ON public.trip_geofences;
CREATE TRIGGER trip_geofences_touch_updated_at
  BEFORE UPDATE ON public.trip_geofences
  FOR EACH ROW
  EXECUTE FUNCTION public.trip_geofences_touch_updated_at();

-- ---------------------------------------------------------------------------
-- Exit detection on driver_locations writes
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.handle_driver_location_geofence()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip_session_id BIGINT;
  v_trip_type TEXT;
  v_school_id BIGINT;
  v_driver_name TEXT;
  v_cab_number TEXT;
  v_fence RECORD;
  v_dist_m DOUBLE PRECISION;
  v_was_outside BOOLEAN;
BEGIN
  IF NEW.driver_id IS NULL OR NEW.latitude IS NULL OR NEW.longitude IS NULL THEN
    RETURN NEW;
  END IF;

  -- Cheap exit for the common case: no geofence configured.
  IF NOT EXISTS (SELECT 1 FROM trip_geofences WHERE is_active) THEN
    RETURN NEW;
  END IF;

  -- Same definition of "on a trip" as handle_driver_location_proximity().
  SELECT ts.trip_session_id, ts.trip_type, ts.school_id
    INTO v_trip_session_id, v_trip_type, v_school_id
  FROM trip_sessions ts
  WHERE ts.driver_id = NEW.driver_id
    AND ts.trip_type IN ('pickup', 'drop')
    AND ts.status IN ('started', 'in_progress')
  ORDER BY ts.created_at DESC
  LIMIT 1;

  IF v_trip_session_id IS NULL THEN
    RETURN NEW;
  END IF;

  FOR v_fence IN
    SELECT g.geofence_id, g.name, g.center_latitude, g.center_longitude, g.radius_m
    FROM trip_geofences g
    WHERE g.is_active
      AND (g.school_id IS NULL OR g.school_id = v_school_id)
  LOOP
    -- Haversine distance in metres.
    v_dist_m := 2 * 6371000 * asin(sqrt(
      power(sin(radians(NEW.latitude - v_fence.center_latitude) / 2), 2)
      + cos(radians(v_fence.center_latitude)) * cos(radians(NEW.latitude))
        * power(sin(radians(NEW.longitude - v_fence.center_longitude) / 2), 2)
    ));

    SELECT st.is_outside INTO v_was_outside
    FROM trip_geofence_state st
    WHERE st.geofence_id = v_fence.geofence_id
      AND st.trip_session_id = v_trip_session_id;

    IF v_dist_m > v_fence.radius_m THEN
      IF v_was_outside IS TRUE THEN
        CONTINUE; -- already alerted for this exit
      END IF;

      INSERT INTO trip_geofence_state (geofence_id, trip_session_id, is_outside, updated_at)
      VALUES (v_fence.geofence_id, v_trip_session_id, TRUE, NOW())
      ON CONFLICT (geofence_id, trip_session_id)
      DO UPDATE SET is_outside = TRUE, updated_at = NOW();

      IF v_driver_name IS NULL THEN
        SELECT d.name, d.cab_number INTO v_driver_name, v_cab_number
        FROM drivers d WHERE d.driver_id = NEW.driver_id;
        v_driver_name := COALESCE(v_driver_name, 'Driver ' || NEW.driver_id);
      END IF;

      INSERT INTO trip_geofence_alerts (
        geofence_id, geofence_name, radius_m, trip_session_id, trip_type, school_id,
        driver_id, driver_name, cab_number, latitude, longitude, distance_m, event_type
      ) VALUES (
        v_fence.geofence_id, v_fence.name, v_fence.radius_m, v_trip_session_id, v_trip_type, v_school_id,
        NEW.driver_id, v_driver_name, v_cab_number, NEW.latitude, NEW.longitude, round(v_dist_m)::int, 'exit'
      );
    ELSIF v_dist_m <= v_fence.radius_m * 0.9 THEN
      -- Back well inside: re-arm so a later exit alerts again.
      IF v_was_outside IS DISTINCT FROM FALSE THEN
        INSERT INTO trip_geofence_state (geofence_id, trip_session_id, is_outside, updated_at)
        VALUES (v_fence.geofence_id, v_trip_session_id, FALSE, NOW())
        ON CONFLICT (geofence_id, trip_session_id)
        DO UPDATE SET is_outside = FALSE, updated_at = NOW();
      END IF;
    END IF;
  END LOOP;

  RETURN NEW;

EXCEPTION
  -- Geofence checks must never abort a driver_locations write.
  WHEN OTHERS THEN
    BEGIN
      INSERT INTO bg_debug_log (driver_id, source, step, result, meta, ts)
      VALUES (NEW.driver_id, 'trigger', 'geofence_uncaught_error', SQLERRM, '{}'::jsonb, NOW());
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS geofence_on_driver_location ON public.driver_locations;
CREATE TRIGGER geofence_on_driver_location
  AFTER INSERT OR UPDATE OF latitude, longitude, driver_id
  ON public.driver_locations
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_driver_location_geofence();

COMMENT ON FUNCTION public.handle_driver_location_geofence IS
  'Fires on driver_locations writes during an active trip: writes one trip_geofence_alerts row when the cab leaves an active trip_geofences circle.';

-- ---------------------------------------------------------------------------
-- Realtime, so the admin panel hears new alerts immediately.
-- The panel also polls, so this is optional if the publication is missing.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'trip_geofence_alerts'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.trip_geofence_alerts;
  END IF;
END;
$$;

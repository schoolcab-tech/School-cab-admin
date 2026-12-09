-- A dashcam is bolted into a cab, so the IMEI and the phone-or-dashcam choice
-- belong to the vehicle. A vehicle has at most one current driver, and a driver
-- has at most one current vehicle: the phone can only report one cab, and two
-- drivers cannot publish into the same cab at once. Students stay on the driver.
-- Driver cab and tracking columns are a projection so existing apps keep working.

ALTER TABLE public.drivers
  ALTER COLUMN cab_number TYPE TEXT,
  ALTER COLUMN vehicle_type TYPE TEXT;

CREATE TABLE IF NOT EXISTS public.vehicles (
  vehicle_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cab_number TEXT NOT NULL,
  vehicle_type TEXT NOT NULL,
  cab_capacity INTEGER NOT NULL CHECK (cab_capacity > 0),
  tracking_source TEXT NOT NULL DEFAULT 'phone',
  tracking_provider TEXT,
  dashcam_imei TEXT,
  camera_offline_since TIMESTAMPTZ,
  driver_id BIGINT REFERENCES public.drivers (driver_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT vehicles_tracking_source_check CHECK (tracking_source IN ('phone', 'dashcam')),
  CONSTRAINT vehicles_tracking_fields_check CHECK (
    (
      tracking_source = 'phone'
      AND dashcam_imei IS NULL
      AND tracking_provider IS NULL
    )
    OR (
      tracking_source = 'dashcam'
      AND dashcam_imei IS NOT NULL
      AND length(btrim(dashcam_imei)) > 0
      AND tracking_provider IS NOT NULL
    )
  )
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'vehicles_tracking_provider_fkey'
  ) THEN
    ALTER TABLE public.vehicles
      ADD CONSTRAINT vehicles_tracking_provider_fkey
      FOREIGN KEY (tracking_provider) REFERENCES public.tracking_providers (slug);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS vehicles_cab_number_active_idx
  ON public.vehicles (cab_number)
  WHERE deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS vehicles_dashcam_imei_active_idx
  ON public.vehicles (dashcam_imei)
  WHERE dashcam_imei IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS vehicles_one_driver_idx
  ON public.vehicles (driver_id)
  WHERE driver_id IS NOT NULL AND deleted_at IS NULL;

DROP TRIGGER IF EXISTS update_vehicles_updated_at ON public.vehicles;
CREATE TRIGGER update_vehicles_updated_at
  BEFORE UPDATE ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- Copies the cab and its device onto the assigned driver, and parks the previous driver.
CREATE OR REPLACE FUNCTION public.project_vehicle_onto_driver()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_setting('schoolcab.vehicle_sync', true) = '1' THEN
    RETURN NEW;
  END IF;

  PERFORM set_config('schoolcab.vehicle_sync', '1', true);

  IF TG_OP = 'UPDATE'
     AND OLD.driver_id IS NOT NULL
     AND OLD.driver_id IS DISTINCT FROM NEW.driver_id THEN
    UPDATE public.drivers
    SET tracking_source = 'phone',
        tracking_provider = NULL,
        dashcam_imei = NULL,
        camera_offline_since = NULL,
        cab_number = 'unassigned-' || driver_id::text
    WHERE driver_id = OLD.driver_id;
  END IF;

  IF NEW.driver_id IS NOT NULL AND NEW.deleted_at IS NULL THEN
    UPDATE public.drivers
    SET cab_number = NEW.cab_number,
        vehicle_type = NEW.vehicle_type,
        cab_capacity = NEW.cab_capacity,
        tracking_source = NEW.tracking_source,
        tracking_provider = NEW.tracking_provider,
        dashcam_imei = NEW.dashcam_imei,
        camera_offline_since = NEW.camera_offline_since
    WHERE driver_id = NEW.driver_id;
  END IF;

  PERFORM set_config('schoolcab.vehicle_sync', '0', true);
  RETURN NEW;
END;
$$;

-- Phone vs dashcam is edited on the vehicle. Writes to the driver columns are ignored.
CREATE OR REPLACE FUNCTION public.protect_driver_tracking_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR current_setting('schoolcab.vehicle_sync', true) = '1' THEN
    RETURN NEW;
  END IF;

  NEW.tracking_source := OLD.tracking_source;
  NEW.tracking_provider := OLD.tracking_provider;
  NEW.dashcam_imei := OLD.dashcam_imei;
  RETURN NEW;
END;
$$;

-- A new driver gets a vehicle. Cab-number edits on the driver update that vehicle.
CREATE OR REPLACE FUNCTION public.sync_driver_cab_to_vehicle()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attached INTEGER;
BEGIN
  IF current_setting('schoolcab.vehicle_sync', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.cab_number IS NOT DISTINCT FROM OLD.cab_number
     AND NEW.vehicle_type IS NOT DISTINCT FROM OLD.vehicle_type
     AND NEW.cab_capacity IS NOT DISTINCT FROM OLD.cab_capacity THEN
    RETURN NEW;
  END IF;

  PERFORM set_config('schoolcab.vehicle_sync', '1', true);

  UPDATE public.vehicles
  SET cab_number = NEW.cab_number,
      vehicle_type = NEW.vehicle_type,
      cab_capacity = GREATEST(COALESCE(NEW.cab_capacity, 1), 1)
  WHERE driver_id = NEW.driver_id
    AND deleted_at IS NULL;

  IF NOT FOUND THEN
    UPDATE public.vehicles
    SET driver_id = NEW.driver_id
    WHERE cab_number = NEW.cab_number
      AND deleted_at IS NULL
      AND driver_id IS NULL;
    GET DIAGNOSTICS v_attached = ROW_COUNT;

    IF v_attached > 0 THEN
      -- The vehicle trigger does not echo while this sync flag is set, so copy here.
      UPDATE public.drivers AS d
      SET cab_number = v.cab_number,
          vehicle_type = v.vehicle_type,
          cab_capacity = v.cab_capacity,
          tracking_source = v.tracking_source,
          tracking_provider = v.tracking_provider,
          dashcam_imei = v.dashcam_imei,
          camera_offline_since = v.camera_offline_since
      FROM public.vehicles AS v
      WHERE v.driver_id = NEW.driver_id
        AND v.deleted_at IS NULL
        AND d.driver_id = NEW.driver_id;
    ELSE
      IF EXISTS (
        SELECT 1 FROM public.vehicles
        WHERE cab_number = NEW.cab_number AND deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Cab number % already belongs to another vehicle', NEW.cab_number
          USING ERRCODE = 'unique_violation';
      END IF;

      INSERT INTO public.vehicles (
        cab_number, vehicle_type, cab_capacity, tracking_source, driver_id
      ) VALUES (
        NEW.cab_number,
        COALESCE(NULLIF(btrim(NEW.vehicle_type), ''), 'unknown'),
        GREATEST(COALESCE(NEW.cab_capacity, 4), 1),
        'phone',
        NEW.driver_id
      );

      UPDATE public.drivers
      SET tracking_source = 'phone',
          tracking_provider = NULL,
          dashcam_imei = NULL
      WHERE driver_id = NEW.driver_id;
    END IF;
  END IF;

  PERFORM set_config('schoolcab.vehicle_sync', '0', true);
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.project_vehicle_onto_driver() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.protect_driver_tracking_fields() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.sync_driver_cab_to_vehicle() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS project_vehicle_onto_driver ON public.vehicles;
CREATE TRIGGER project_vehicle_onto_driver
  AFTER INSERT OR UPDATE ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.project_vehicle_onto_driver();

DROP TRIGGER IF EXISTS protect_driver_tracking_fields ON public.drivers;
CREATE TRIGGER protect_driver_tracking_fields
  BEFORE INSERT OR UPDATE ON public.drivers
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_driver_tracking_fields();

DROP TRIGGER IF EXISTS sync_driver_cab_to_vehicle ON public.drivers;
CREATE TRIGGER sync_driver_cab_to_vehicle
  AFTER INSERT OR UPDATE ON public.drivers
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_driver_cab_to_vehicle();

INSERT INTO public.vehicles (
  cab_number,
  vehicle_type,
  cab_capacity,
  tracking_source,
  tracking_provider,
  dashcam_imei,
  camera_offline_since,
  driver_id
)
SELECT
  d.cab_number,
  COALESCE(NULLIF(btrim(d.vehicle_type), ''), 'unknown'),
  GREATEST(COALESCE(d.cab_capacity, 4), 1),
  CASE
    WHEN d.tracking_source = 'dashcam'
      AND NULLIF(btrim(d.dashcam_imei), '') IS NOT NULL
      AND d.imei_rank = 1
      AND d.provider_slug IS NOT NULL
    THEN 'dashcam'
    ELSE 'phone'
  END,
  CASE
    WHEN d.tracking_source = 'dashcam'
      AND NULLIF(btrim(d.dashcam_imei), '') IS NOT NULL
      AND d.imei_rank = 1
      AND d.provider_slug IS NOT NULL
    THEN d.provider_slug
    ELSE NULL
  END,
  CASE
    WHEN d.tracking_source = 'dashcam'
      AND NULLIF(btrim(d.dashcam_imei), '') IS NOT NULL
      AND d.imei_rank = 1
      AND d.provider_slug IS NOT NULL
    THEN btrim(d.dashcam_imei)
    ELSE NULL
  END,
  CASE
    WHEN d.tracking_source = 'dashcam'
      AND NULLIF(btrim(d.dashcam_imei), '') IS NOT NULL
      AND d.imei_rank = 1
      AND d.provider_slug IS NOT NULL
    THEN d.camera_offline_since
    ELSE NULL
  END,
  d.driver_id
FROM (
  SELECT
    drivers.*,
    row_number() OVER (
      PARTITION BY NULLIF(btrim(drivers.dashcam_imei), '')
      ORDER BY drivers.deleted_at NULLS FIRST, drivers.driver_id
    ) AS imei_rank,
    COALESCE(
      (SELECT p.slug FROM public.tracking_providers p WHERE p.slug = drivers.tracking_provider),
      (SELECT p.slug FROM public.tracking_providers p WHERE p.slug = 'traqcare' LIMIT 1)
    ) AS provider_slug
  FROM public.drivers AS drivers
) AS d
WHERE NOT EXISTS (
  SELECT 1
  FROM public.vehicles v
  WHERE v.deleted_at IS NULL
    AND (v.driver_id = d.driver_id OR v.cab_number = d.cab_number)
);

-- Location writes follow the vehicle assigned to this driver.
CREATE OR REPLACE FUNCTION public.enforce_vehicle_location_source()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source TEXT;
  v_role TEXT;
BEGIN
  SELECT tracking_source INTO v_source
  FROM public.vehicles
  WHERE driver_id = NEW.driver_id
    AND deleted_at IS NULL;

  IF v_source IS NULL THEN
    SELECT tracking_source INTO v_source
    FROM public.drivers
    WHERE driver_id = NEW.driver_id;
  END IF;

  IF v_source IS NULL THEN
    RETURN NEW;
  END IF;

  BEGIN
    v_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_role := NULL;
  END;

  IF v_source = 'dashcam' AND v_role IS DISTINCT FROM 'service_role' THEN
    IF TG_OP = 'UPDATE' THEN
      NEW.latitude := OLD.latitude;
      NEW.longitude := OLD.longitude;
      NEW.heading := OLD.heading;
      NEW.speed := OLD.speed;
      NEW.last_seen_at := OLD.last_seen_at;
      NEW.location_source := 'dashcam';
      NEW.camera_online := OLD.camera_online;
    END IF;
  ELSIF v_source = 'phone' AND NEW.location_source = 'dashcam' AND v_role IS DISTINCT FROM 'service_role' THEN
    IF TG_OP = 'UPDATE' THEN
      NEW.latitude := OLD.latitude;
      NEW.longitude := OLD.longitude;
      NEW.heading := OLD.heading;
      NEW.speed := OLD.speed;
      NEW.last_seen_at := OLD.last_seen_at;
      NEW.location_source := OLD.location_source;
      NEW.camera_online := OLD.camera_online;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.vehicles TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.vehicles_vehicle_id_seq TO authenticated;

DROP POLICY IF EXISTS vehicles_read ON public.vehicles;
CREATE POLICY vehicles_read ON public.vehicles
  FOR SELECT TO authenticated
  USING (deleted_at IS NULL);

DROP POLICY IF EXISTS vehicles_admin_insert ON public.vehicles;
CREATE POLICY vehicles_admin_insert ON public.vehicles
  FOR INSERT TO authenticated
  WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS vehicles_admin_update ON public.vehicles;
CREATE POLICY vehicles_admin_update ON public.vehicles
  FOR UPDATE TO authenticated
  USING (public.is_platform_admin())
  WITH CHECK (public.is_platform_admin());

DROP POLICY IF EXISTS vehicles_admin_delete ON public.vehicles;
CREATE POLICY vehicles_admin_delete ON public.vehicles
  FOR DELETE TO authenticated
  USING (public.is_platform_admin());

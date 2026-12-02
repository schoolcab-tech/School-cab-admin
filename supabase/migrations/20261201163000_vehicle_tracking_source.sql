-- Per-vehicle GPS and camera source. Phone stays the default.
-- off_route_meters and reminder_lead_minutes stay null until an admin sets them.
-- Those two alerts do not fire while the value is null.

ALTER TABLE public.drivers
  ADD COLUMN IF NOT EXISTS tracking_source TEXT NOT NULL DEFAULT 'phone',
  ADD COLUMN IF NOT EXISTS dashcam_imei TEXT,
  ADD COLUMN IF NOT EXISTS off_route_meters INTEGER,
  ADD COLUMN IF NOT EXISTS reminder_lead_minutes INTEGER,
  ADD COLUMN IF NOT EXISTS camera_offline_since TIMESTAMPTZ;

ALTER TABLE public.drivers
  DROP CONSTRAINT IF EXISTS drivers_tracking_source_check;

ALTER TABLE public.drivers
  ADD CONSTRAINT drivers_tracking_source_check
  CHECK (tracking_source IN ('phone', 'dashcam'));

ALTER TABLE public.driver_locations
  ADD COLUMN IF NOT EXISTS location_source TEXT NOT NULL DEFAULT 'phone',
  ADD COLUMN IF NOT EXISTS camera_online BOOLEAN;

ALTER TABLE public.driver_locations
  DROP CONSTRAINT IF EXISTS driver_locations_location_source_check;

ALTER TABLE public.driver_locations
  ADD CONSTRAINT driver_locations_location_source_check
  CHECK (location_source IN ('phone', 'dashcam'));

CREATE TABLE IF NOT EXISTS public.vehicle_alert_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL,
  alert_key TEXT NOT NULL,
  alert_date DATE NOT NULL DEFAULT (timezone('Asia/Kolkata', now()))::date,
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (driver_id, alert_key, alert_date)
);

-- Phone uploads are ignored while the vehicle is on the dashcam.
-- Dashcam uploads are ignored while the vehicle is on the phone.
CREATE OR REPLACE FUNCTION public.enforce_vehicle_location_source()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source TEXT;
BEGIN
  SELECT tracking_source INTO v_source
  FROM public.drivers
  WHERE driver_id = NEW.driver_id;

  IF v_source IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_source = 'dashcam' AND COALESCE(NEW.location_source, 'phone') <> 'dashcam' THEN
    IF TG_OP = 'UPDATE' THEN
      NEW.latitude := OLD.latitude;
      NEW.longitude := OLD.longitude;
      NEW.heading := OLD.heading;
      NEW.speed := OLD.speed;
      NEW.last_seen_at := OLD.last_seen_at;
      NEW.location_source := OLD.location_source;
      NEW.camera_online := OLD.camera_online;
    END IF;
  ELSIF v_source = 'phone' AND NEW.location_source = 'dashcam' THEN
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

DROP TRIGGER IF EXISTS enforce_vehicle_location_source ON public.driver_locations;
CREATE TRIGGER enforce_vehicle_location_source
  BEFORE INSERT OR UPDATE ON public.driver_locations
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_vehicle_location_source();

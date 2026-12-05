-- Phone GPS updates were still moving the pin. The phone app does not send
-- location_source, so an update kept the existing 'dashcam' value and the old
-- trigger treated it as a dashcam write. Only the sync job may move a dashcam cab.

CREATE OR REPLACE FUNCTION public.enforce_vehicle_location_source()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_source TEXT;
  v_role TEXT;
BEGIN
  SELECT tracking_source INTO v_source
  FROM public.drivers
  WHERE driver_id = NEW.driver_id;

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

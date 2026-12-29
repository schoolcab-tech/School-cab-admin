-- ============================================================================
-- Website enquiry form (schoolcab.in/contact): new optional fields, and a push
-- of every enquiry to TeleCRM.
--
-- Apply this BEFORE deploying the website change: the new form writes the
-- address and school columns and may leave email and message empty.
-- Deploy the edge function website-enquiry-telecrm (--no-verify-jwt) as well.
-- The enquiry is always saved first; a TeleCRM problem never blocks the form.
-- ============================================================================

ALTER TABLE public.website_contact_form_response
  ADD COLUMN IF NOT EXISTS address TEXT NULL,
  ADD COLUMN IF NOT EXISTS school TEXT NULL,
  ADD COLUMN IF NOT EXISTS telecrm_pushed_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS telecrm_error TEXT NULL;

ALTER TABLE public.website_contact_form_response
  ALTER COLUMN email DROP NOT NULL,
  ALTER COLUMN message DROP NOT NULL;

-- Shared secret between the trigger and the edge function.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'website_enquiry_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'website_enquiry_secret',
      'Shared secret between the website enquiry trigger and edge function'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.website_enquiry_secret()
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'website_enquiry_secret';
$$;

REVOKE ALL ON FUNCTION public.website_enquiry_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.website_enquiry_secret() TO service_role;

CREATE OR REPLACE FUNCTION public.push_website_enquiry_to_telecrm()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/website-enquiry-telecrm',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-enquiry-secret', public.website_enquiry_secret()
    ),
    body := jsonb_build_object('id', NEW.id),
    timeout_milliseconds := 30000
  );
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'website enquiry TeleCRM push not queued: %', SQLERRM;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.push_website_enquiry_to_telecrm() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS website_enquiry_telecrm ON public.website_contact_form_response;
CREATE TRIGGER website_enquiry_telecrm
  AFTER INSERT ON public.website_contact_form_response
  FOR EACH ROW EXECUTE FUNCTION public.push_website_enquiry_to_telecrm();

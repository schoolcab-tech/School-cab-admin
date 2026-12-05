-- Dashcam GPS sync runs on Supabase Cron every 10 seconds, replacing the Vercel cron.
-- The Traqcare API key lives in Vault as 'traqcare_api_key'; store it once with
--   select vault.create_secret('<key>', 'traqcare_api_key', 'Traqcare API key');
-- The cron job proves itself to the function with 'traqcare_sync_secret', generated here.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'traqcare_sync_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'traqcare_sync_secret',
      'Shared secret between the traqcare-sync cron job and edge function'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.traqcare_sync_config()
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'api_key', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'traqcare_api_key'),
    'sync_secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'traqcare_sync_secret')
  );
$$;

REVOKE ALL ON FUNCTION public.traqcare_sync_config() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.traqcare_sync_config() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'traqcare-sync') THEN
    PERFORM cron.unschedule('traqcare-sync');
  END IF;
END;
$$;

SELECT cron.schedule(
  'traqcare-sync',
  '10 seconds',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/traqcare-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'traqcare_sync_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 9000
  );
  $$
);

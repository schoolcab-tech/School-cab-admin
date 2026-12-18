-- One-time job: call parents in the "Link Pending Calls" tab (built by
-- parent-calling-sheet-tools {"action":"build"}). Every 15 minutes at :07/:22/:37/:52,
-- a few minutes after the main dialer, so new Meta leads go first. The dialer itself
-- only dials 08:00–22:00 IST, and only while the secret LINK_PENDING_ENABLED is "true".
-- Remove when the tab is done: select cron.unschedule('parent-calling-dialer-link-pending');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'parent-calling-dialer-link-pending') THEN
    PERFORM cron.unschedule('parent-calling-dialer-link-pending');
  END IF;
END;
$$;

SELECT cron.schedule(
  'parent-calling-dialer-link-pending',
  '7-59/15 2-16 * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/parent-calling-dialer',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dialer-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'parent_calling_dialer_secret')
    ),
    body := '{"tab": "Link Pending Calls"}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

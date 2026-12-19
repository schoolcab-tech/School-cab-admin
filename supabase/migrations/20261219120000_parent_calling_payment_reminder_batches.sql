-- Daily payment reminders start at 11:00 IST and continue every 5 minutes until 11:25
-- (6 runs of up to 30 calls). The dialer calls each parent at most once a day, so
-- runs after everyone due has been called do nothing.
select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'parent-calling-payment-reminder'),
  schedule := '30-59/5 5 * * *'
);
select cron.alter_job(
  job_id := (select jobid from cron.job where jobname = 'parent-calling-payment-reminder'),
  active := true
);

-- Busy parents: tried again the same day, from 15:30 to 20:15 IST (the dialer keeps calls
-- 4 hours apart and makes at most 3 a day).
select cron.schedule(
  'parent-calling-payment-reminder-busy',
  '*/15 10-14 * * *',
  $$
  select net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/parent-calling-dialer',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dialer-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'parent_calling_dialer_secret')
    ),
    body := '{"mode": "payment_reminder", "retry_busy": true}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

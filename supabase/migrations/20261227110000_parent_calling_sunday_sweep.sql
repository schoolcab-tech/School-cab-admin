-- Daily sweep (parent-calling-dialer mode "sunday_sweep", first run on Sundays, daily since
-- 29 Dec 2026): one row per number per day,
-- so each number gets one call (and at most one busy retry) however many runs there are.
create table if not exists public.parent_calling_sweep (
  id uuid primary key default gen_random_uuid(),
  sweep_date date not null,
  phone text not null,
  lead_id uuid,
  flow text not null,              -- payment_reminder | followup | cold
  kind text not null default 'first', -- first | busy_retry
  status text not null default 'calling', -- calling | called | failed
  attempt_id text,
  error text,
  created_at timestamptz not null default now(),
  unique (sweep_date, phone, kind)
);
alter table public.parent_calling_sweep enable row level security;
-- Read-only for signed-in admins (the dialer writes with the service role).
create policy parent_calling_sweep_read on public.parent_calling_sweep
  for select to authenticated using (true);

-- Sweep calls per number on all days, for the 10-call cap on non-payment calls.
create or replace view public.parent_calling_sweep_counts with (security_invoker = true) as
  select phone, count(*) filter (where status = 'called') as calls, max(sweep_date) as last_sweep_date
  from public.parent_calling_sweep group by phone;
grant select on public.parent_calling_sweep_counts to authenticated, service_role;

-- Every day, 10:30–20:25 IST (05:00–14:55 UTC), every 5 minutes, until the day's sweep is done.
select cron.schedule('parent-calling-sunday-sweep', '*/5 5-14 * * *', $$
  select net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/parent-calling-dialer',
    headers := jsonb_build_object('Content-Type','application/json',
      'x-dialer-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'parent_calling_dialer_secret')),
    body := '{"mode": "sunday_sweep"}'::jsonb, timeout_milliseconds := 120000);
$$);

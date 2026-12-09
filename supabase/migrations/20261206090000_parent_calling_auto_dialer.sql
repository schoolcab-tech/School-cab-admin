-- Auto-dialer: every 15 minutes, 08:00–22:00 IST, read new Meta leads from the
-- "School Cab Leads" Google Sheet (Sheet1) and place one Sarvam instant outbound
-- call per new lead. One row here per sheet lead (Meta lead id), so a lead is
-- never called twice even if two runs overlap.
--
-- Sarvam and Google credentials are Edge Function secrets (see AUTO-DIALER.md).
-- The cron job proves itself to the function with 'parent_calling_dialer_secret',
-- generated here.

create table if not exists public.parent_calling_sheet_leads (
  id uuid primary key default gen_random_uuid(),
  sheet_lead_id text not null,
  phone text,
  full_name text,
  platform text,
  lead_created_at timestamptz,
  status text not null default 'calling' check (
    status in (
      'calling',          -- claimed, Sarvam request in flight
      'called',           -- Sarvam accepted the call (attempt_id set)
      'failed',           -- Sarvam rejected the request
      'skipped_invalid',  -- test lead or bad phone
      'skipped_existing', -- created before DIALER_START_AFTER
      'skipped_manual',   -- the team already wrote a note on the row
      'skipped_duplicate',-- same phone already called by the dialer
      'skipped_dnc'       -- phone marked do_not_call
    )
  ),
  attempt_id text,
  error text,
  called_at timestamptz,
  result_status text,     -- connected / no_answer / busy / failed (from the webhook)
  outcome_tag text,
  result_at timestamptz,
  result_synced boolean not null default true,
  created_at timestamptz not null default now(),
  constraint parent_calling_sheet_leads_lead_key unique (sheet_lead_id)
);

create index if not exists idx_parent_calling_sheet_leads_attempt
  on public.parent_calling_sheet_leads (attempt_id);
create index if not exists idx_parent_calling_sheet_leads_phone
  on public.parent_calling_sheet_leads (phone);
create index if not exists idx_parent_calling_sheet_leads_unsynced
  on public.parent_calling_sheet_leads (result_synced)
  where result_synced = false;

alter table public.parent_calling_sheet_leads enable row level security;

grant select on table public.parent_calling_sheet_leads to authenticated;

drop policy if exists parent_calling_sheet_leads_admin_read on public.parent_calling_sheet_leads;
create policy parent_calling_sheet_leads_admin_read
  on public.parent_calling_sheet_leads
  for select
  to authenticated
  using (public.is_platform_admin());

-- Shared secret between the cron job and the edge function.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'parent_calling_dialer_secret') THEN
    PERFORM vault.create_secret(
      encode(extensions.gen_random_bytes(32), 'hex'),
      'parent_calling_dialer_secret',
      'Shared secret between the parent-calling-dialer cron job and edge function'
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.parent_calling_dialer_secret()
RETURNS text
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'parent_calling_dialer_secret';
$$;

REVOKE ALL ON FUNCTION public.parent_calling_dialer_secret() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.parent_calling_dialer_secret() TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'parent-calling-dialer') THEN
    PERFORM cron.unschedule('parent-calling-dialer');
  END IF;
END;
$$;

-- pg_cron runs in UTC. 02:00–16:45 UTC every 15 min = 07:30–22:15 IST.
-- The function itself only dials between 08:00 and 22:00 IST, so the
-- 07:30, 07:45 and 22:15 runs do nothing.
SELECT cron.schedule(
  'parent-calling-dialer',
  '*/15 2-16 * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/parent-calling-dialer',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dialer-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'parent_calling_dialer_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

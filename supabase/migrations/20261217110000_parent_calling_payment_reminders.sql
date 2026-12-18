-- Daily payment-reminder calls for hot leads who were sent the payment link but have
-- not paid, plus a payment flag the team sets in the admin panel.
--
-- payment_status (team-owned, set in the admin panel "Payment" column):
--   null       not marked yet (treated as not paid)
--   'not_paid' team checked: not paid
--   'pending'  the parent said on a call that they paid; the team must verify
--   'paid'     team verified the payment
-- The dialer ({"mode":"payment_reminder"}) calls a lead at most once a day while
-- payment_status is null or 'not_paid', only while the Edge Function secret
-- PAYMENT_REMINDER_ENABLED is "true".

alter table public.parent_calling_leads
  add column if not exists link_sent_at timestamptz,
  add column if not exists payment_status text,
  add column if not exists payment_marked_at timestamptz,
  add column if not exists payment_marked_by text,
  add column if not exists payment_reminder_count int not null default 0,
  add column if not exists last_payment_reminder_at timestamptz;

alter table public.parent_calling_leads
  drop constraint if exists parent_calling_leads_payment_status_check;
alter table public.parent_calling_leads
  add constraint parent_calling_leads_payment_status_check
  check (payment_status is null or payment_status in ('pending', 'paid', 'not_paid'));

create index if not exists idx_parent_calling_leads_payment
  on public.parent_calling_leads (follow_up_status, payment_status)
  where deleted_at is null;

-- Leads that already had the link: date it from their first hot call
-- (or their last call when there is none).
update public.parent_calling_leads l
set link_sent_at = coalesce(
  (select min(c.created_at) from public.parent_calling_calls c
    where c.phone = l.phone and c.outcome_tag = 'hot_link_sent' and c.deleted_at is null),
  l.last_called_at,
  l.updated_at
)
where l.link_sent_at is null
  and l.follow_up_status in ('link_sent', 'reminded');

-- Leads the team already marked "Paid" (follow_up_status 'converted') count as paid.
update public.parent_calling_leads
set payment_status = 'paid', payment_marked_at = coalesce(payment_marked_at, updated_at)
where follow_up_status = 'converted' and payment_status is null;

-- Once a day at 11:00 IST (05:30 UTC).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'parent-calling-payment-reminder') THEN
    PERFORM cron.unschedule('parent-calling-payment-reminder');
  END IF;
END;
$$;

SELECT cron.schedule(
  'parent-calling-payment-reminder',
  '30 5 * * *',
  $$
  SELECT net.http_post(
    url := 'https://wusekilmebfbikwspiic.supabase.co/functions/v1/parent-calling-dialer',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-dialer-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'parent_calling_dialer_secret')
    ),
    body := '{"mode": "payment_reminder"}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);

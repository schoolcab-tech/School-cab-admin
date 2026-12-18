-- Payment reminders: when a parent asks to be called later ("kuch din baad", "Monday ko"),
-- parent-calling-webhook sets this, and the daily payment-reminder run skips the lead
-- until then. The time they named, or 3 days when no time can be read.
alter table public.parent_calling_leads
  add column if not exists payment_reminder_snooze_until timestamptz;

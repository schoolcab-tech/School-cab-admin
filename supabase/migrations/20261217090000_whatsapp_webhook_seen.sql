-- WhatsApp message ids already logged to TeleCRM by parent-whatsapp-webhook,
-- so a message that arrives under both "messages" and "standby" is logged once.
create table if not exists public.whatsapp_webhook_seen (
  message_id text primary key,
  seen_at timestamptz not null default now()
);
alter table public.whatsapp_webhook_seen enable row level security;
-- No policies: only the service role (edge function) reads or writes it.

-- Follow-up calls and call memory for the Aakash parent-calling agent.
--
-- parent_calling_memory: one row per phone. parent-calling-webhook keeps a short
-- running summary of every call, and parent-calling-dialer passes it to Sarvam
-- as previous_call_summary so Aakash can pick up where the last call ended.
--
-- parent_calling_followups: calls to place later. The webhook schedules them
-- (no answer, busy, a callback time the parent asked for, a nudge for warm
-- leads); the dialer places the ones that are due, only when the Edge Function
-- secret FOLLOWUPS_ENABLED is "true".

create table if not exists public.parent_calling_followups (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  sheet_lead_id text,
  full_name text,
  reason text check (reason in ('no_answer', 'busy', 'callback_requested', 'interested_nudge')),
  attempt_no int not null default 1,
  due_at timestamptz not null,
  status text not null default 'pending' check (
    status in ('pending', 'calling', 'called', 'cancelled', 'failed')
  ),
  source_attempt_id text,   -- the Sarvam call that scheduled this follow-up
  attempt_id text,          -- the Sarvam call placed for this follow-up
  called_at timestamptz,
  result_status text,       -- connected / no_answer / busy / failed (from the webhook)
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_parent_calling_followups_status_due
  on public.parent_calling_followups (status, due_at);
create index if not exists idx_parent_calling_followups_phone
  on public.parent_calling_followups (phone);

create table if not exists public.parent_calling_memory (
  phone text primary key,
  full_name text,
  last_call_at timestamptz,
  last_status text,
  call_count int not null default 0,
  summary text,
  last_variables jsonb,
  callback_time_text text,
  updated_at timestamptz not null default now()
);

alter table public.parent_calling_followups enable row level security;
alter table public.parent_calling_memory enable row level security;

grant select on table public.parent_calling_followups to authenticated;
grant select on table public.parent_calling_memory to authenticated;

drop policy if exists parent_calling_followups_admin_read on public.parent_calling_followups;
create policy parent_calling_followups_admin_read
  on public.parent_calling_followups
  for select
  to authenticated
  using (public.is_platform_admin());

drop policy if exists parent_calling_memory_admin_read on public.parent_calling_memory;
create policy parent_calling_memory_admin_read
  on public.parent_calling_memory
  for select
  to authenticated
  using (public.is_platform_admin());

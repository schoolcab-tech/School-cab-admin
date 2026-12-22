-- Parent calling page: one row per call with its lead's fields, so the admin panel can
-- load 50 calls at a time and filter/search in the database instead of loading every call.
-- security_invoker: the view uses the signed-in admin's own access to the two tables.
create or replace view public.parent_calling_call_list
with (security_invoker = true) as
select
  c.id, c.attempt_id, c.campaign_id, c.cohort_id, c.app_id, c.phone, c.user_identifier,
  c.parent_name, c.child_name, c.agent_phone_number, c.connectivity_status,
  c.completion_status, c.failure_reason, c.next_action_status, c.duration_sec,
  c.interaction_id, c.retry_attempt, c.executed_at, c.started_at, c.ended_at,
  c.whatsapp_number, c.child_class, c.child_count, c.school_name, c.pickup_area,
  c.direction, c.current_mode, c.main_pain, c.route_status, c.distance_km, c.fee_quoted,
  c.prebook_explained, c.link_agreed, c.objection_codes, c.unanswered_questions,
  c.callback_time, c.lead_score, c.outcome_tag, c.needs_human, c.call_summary, c.created_at,
  regexp_replace(coalesce(c.phone, ''), '\D', '', 'g') as phone_digits,
  l.id as lead_id,
  l.outcome_tag as lead_tag,
  coalesce(l.follow_up_status, 'open') as follow_up_status,
  coalesce(l.lead_status, 'new') as lead_status,
  l.link_sent_at,
  l.payment_status,
  coalesce(l.payment_status, 'not_paid') = 'not_paid' as payment_open,
  l.payment_marked_at,
  l.payment_marked_by,
  coalesce(l.payment_reminder_count, 0) as payment_reminder_count,
  l.last_payment_reminder_at,
  l.payment_reminder_snooze_until
from public.parent_calling_calls c
left join public.parent_calling_leads l
  on l.phone = c.phone and l.deleted_at is null
where c.deleted_at is null;

grant select on public.parent_calling_call_list to authenticated;

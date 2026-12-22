import { supabase } from "@/integrations/supabase/client";

export type ParentCallingOutcome =
  | "hot_link_sent"
  | "warm"
  | "callback"
  | "human_callback"
  | "not_serviceable"
  | "cold"
  | "invalid"
  | "do_not_call";

export type ParentCallingFollowUp =
  | "open"
  | "link_sent"
  | "reminded"
  | "converted"
  | "closed";

export type ParentCallingLeadStatus =
  | "new"
  | "interested"
  | "price_objection"
  | "callback"
  | "not_interested"
  | "flagged"
  | "do_not_call";

// Team-set payment flag. null = not marked yet. "pending" = the parent said on a
// payment-reminder call that they paid; the team still has to verify.
export type ParentCallingPaymentStatus = "paid" | "not_paid" | "pending";

export interface ParentCallingCall {
  id: string;
  attempt_id: string | null;
  campaign_id: string | null;
  cohort_id: string | null;
  app_id: string | null;
  phone: string | null;
  user_identifier: string | null;
  parent_name: string | null;
  child_name: string | null;
  agent_phone_number: string | null;
  connectivity_status: string | null;
  completion_status: string | null;
  failure_reason: string | null;
  next_action_status: string | null;
  duration_sec: number | null;
  interaction_id: string | null;
  retry_attempt: number | null;
  executed_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  whatsapp_number: string | null;
  child_class: string | null;
  child_count: number | null;
  school_name: string | null;
  pickup_area: string | null;
  direction: string | null;
  current_mode: string | null;
  main_pain: string | null;
  route_status: string | null;
  distance_km: number | null;
  fee_quoted: number | null;
  prebook_explained: string | null;
  link_agreed: string | null;
  objection_codes: string | null;
  unanswered_questions: string | null;
  callback_time: string | null;
  lead_score: number | null;
  outcome_tag: string | null;
  needs_human: string | null;
  call_summary: string | null;
  agent_variables: Record<string, unknown> | null;
  transcript: Array<{ role?: string; en_text?: string; indic_text?: string }> | null;
  raw_payload: Record<string, unknown> | null;
  created_at: string;
  lead_id: string | null;
  // The lead's own tag (hot / warm / …), editable by the team. outcome_tag above is what
  // this one call was tagged.
  lead_tag: ParentCallingOutcome | null;
  follow_up_status: ParentCallingFollowUp;
  lead_status: ParentCallingLeadStatus;
  link_sent_at: string | null;
  payment_status: ParentCallingPaymentStatus | null;
  payment_marked_at: string | null;
  payment_marked_by: string | null;
  payment_reminder_count: number;
  last_payment_reminder_at: string | null;
  payment_reminder_snooze_until: string | null;
}

type LeadInfo = {
  id: string;
  outcome_tag: ParentCallingOutcome | null;
  follow_up_status: ParentCallingFollowUp;
  lead_status: ParentCallingLeadStatus;
  link_sent_at: string | null;
  payment_status: ParentCallingPaymentStatus | null;
  payment_marked_at: string | null;
  payment_marked_by: string | null;
  payment_reminder_count: number;
  last_payment_reminder_at: string | null;
  payment_reminder_snooze_until: string | null;
};

const PAGE_SIZE = 1000;

const CALL_LIST_COLUMNS = [
  "id",
  "attempt_id",
  "campaign_id",
  "cohort_id",
  "app_id",
  "phone",
  "user_identifier",
  "parent_name",
  "child_name",
  "agent_phone_number",
  "connectivity_status",
  "completion_status",
  "failure_reason",
  "next_action_status",
  "duration_sec",
  "interaction_id",
  "retry_attempt",
  "executed_at",
  "started_at",
  "ended_at",
  "whatsapp_number",
  "child_class",
  "child_count",
  "school_name",
  "pickup_area",
  "direction",
  "current_mode",
  "main_pain",
  "route_status",
  "distance_km",
  "fee_quoted",
  "prebook_explained",
  "link_agreed",
  "objection_codes",
  "unanswered_questions",
  "callback_time",
  "lead_score",
  "outcome_tag",
  "needs_human",
  "call_summary",
  "created_at",
].join(", ");

async function fetchAllPages(
  loadPage: (
    from: number,
    to: number,
  ) => Promise<{ data: unknown[] | null; error: { message: string } | null }>,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await loadPage(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const page = data ?? [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
  }
}

export async function getParentCallingCalls(): Promise<ParentCallingCall[]> {
  const [callRows, leadRows] = await Promise.all([
    fetchAllPages((from, to) =>
      (supabase as any)
        .from("parent_calling_calls")
        .select(CALL_LIST_COLUMNS)
        .is("deleted_at", null)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)
    ),
    fetchAllPages((from, to) =>
      (supabase as any)
        .from("parent_calling_leads")
        .select(
          "id, phone, outcome_tag, follow_up_status, lead_status, link_sent_at, payment_status, payment_marked_at, payment_marked_by, payment_reminder_count, last_payment_reminder_at, payment_reminder_snooze_until",
        )
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const leadByPhone = new Map<string, LeadInfo>();
  for (const lead of leadRows as Array<
    Omit<LeadInfo, "lead_status" | "payment_reminder_count"> & {
      phone: string | null;
      lead_status: ParentCallingLeadStatus | null;
      payment_reminder_count: number | null;
    }
  >) {
    if (lead.phone) {
      leadByPhone.set(lead.phone, {
        id: lead.id,
        outcome_tag: lead.outcome_tag ?? null,
        follow_up_status: lead.follow_up_status,
        lead_status: lead.lead_status ?? "new",
        link_sent_at: lead.link_sent_at ?? null,
        payment_status: lead.payment_status ?? null,
        payment_marked_at: lead.payment_marked_at ?? null,
        payment_marked_by: lead.payment_marked_by ?? null,
        payment_reminder_count: lead.payment_reminder_count ?? 0,
        last_payment_reminder_at: lead.last_payment_reminder_at ?? null,
        payment_reminder_snooze_until: lead.payment_reminder_snooze_until ?? null,
      });
    }
  }

  return (callRows as ParentCallingCall[]).map((call) => {
    const lead = call.phone ? leadByPhone.get(call.phone) : undefined;
    return {
      ...call,
      lead_id: lead?.id ?? null,
      lead_tag: lead?.outcome_tag ?? null,
      follow_up_status: lead?.follow_up_status ?? "open",
      lead_status: lead?.lead_status ?? "new",
      link_sent_at: lead?.link_sent_at ?? null,
      payment_status: lead?.payment_status ?? null,
      payment_marked_at: lead?.payment_marked_at ?? null,
      payment_marked_by: lead?.payment_marked_by ?? null,
      payment_reminder_count: lead?.payment_reminder_count ?? 0,
      last_payment_reminder_at: lead?.last_payment_reminder_at ?? null,
      payment_reminder_snooze_until: lead?.payment_reminder_snooze_until ?? null,
    };
  });
}

export async function getParentCallingCallDetail(id: string): Promise<
  Pick<ParentCallingCall, "transcript" | "agent_variables" | "raw_payload">
> {
  const { data, error } = await (supabase as any)
    .from("parent_calling_calls")
    .select("transcript, agent_variables, raw_payload")
    .eq("id", id)
    .maybeSingle();

  if (error) throw error;
  return {
    transcript: data?.transcript ?? null,
    agent_variables: data?.agent_variables ?? null,
    raw_payload: data?.raw_payload ?? null,
  };
}

export async function updateParentCallingFollowUp(
  id: string,
  followUpStatus: ParentCallingFollowUp,
): Promise<void> {
  const { error } = await (supabase as any)
    .from("parent_calling_leads")
    .update({ follow_up_status: followUpStatus })
    .eq("id", id);

  if (error) throw error;

  // Payment reminders start 20 hours after link_sent_at, so a link marked as sent by hand
  // needs a time too.
  if (followUpStatus === "link_sent") {
    const { error: linkError } = await (supabase as any)
      .from("parent_calling_leads")
      .update({ link_sent_at: new Date().toISOString() })
      .eq("id", id)
      .is("link_sent_at", null);
    if (linkError) throw linkError;
  }
}

// Hot / warm / cold, set by the team. A parent who asked not to be called keeps that tag.
export async function updateParentCallingLeadTag(
  id: string,
  leadTag: ParentCallingOutcome,
): Promise<void> {
  const { data, error } = await (supabase as any)
    .from("parent_calling_leads")
    .update({ outcome_tag: leadTag })
    .eq("id", id)
    .or("outcome_tag.is.null,outcome_tag.neq.do_not_call")
    .select("id");

  if (error) throw error;
  if (!data?.length) throw new Error("Lead not updated");
}

export async function updateParentCallingLeadStatus(
  id: string,
  leadStatus: ParentCallingLeadStatus,
): Promise<void> {
  const { error } = await (supabase as any)
    .from("parent_calling_leads")
    .update({ lead_status: leadStatus })
    .eq("id", id);

  if (error) throw error;
}

// Paid / not paid / pending, with who set it and when. Marking paid also sets the
// follow-up to "Paid" (converted) so the two columns agree.
export async function updateParentCallingPaymentStatus(
  id: string,
  paymentStatus: ParentCallingPaymentStatus | null,
): Promise<void> {
  const { data: auth } = await supabase.auth.getUser();
  const update: Record<string, unknown> = {
    payment_status: paymentStatus,
    payment_marked_at: paymentStatus ? new Date().toISOString() : null,
    payment_marked_by: paymentStatus ? auth?.user?.email ?? auth?.user?.id ?? null : null,
  };
  if (paymentStatus === "paid") update.follow_up_status = "converted";
  const { error } = await (supabase as any)
    .from("parent_calling_leads")
    .update(update)
    .eq("id", id);

  if (error) throw error;

  // Marked back to not done after "paid": put the lead back in the payment reminder
  // queue (the bot only calls leads whose follow-up status is link_sent or reminded).
  if (paymentStatus === "not_paid") {
    const { error: reopenError } = await (supabase as any)
      .from("parent_calling_leads")
      .update({ follow_up_status: "link_sent" })
      .eq("id", id)
      .eq("follow_up_status", "converted");
    if (reopenError) throw reopenError;
  }
}

export async function softDeleteParentCallingCall(id: string): Promise<void> {
  const { error } = await (supabase as any)
    .from("parent_calling_calls")
    .update({ deleted_at: new Date().toISOString() })
    .eq("id", id);

  if (error) throw error;
}

// ---- Paged loading (view parent_calling_call_list) ----------------------------------
// The page loads 50 calls at a time; filters and search run in the database.

export interface ParentCallingCallQuery {
  callTag: string; // "all" or an outcome tag of the call
  leadTag: string; // "all" or the lead's tag
  leadStatus: string; // "all" or a lead status
  payment: string; // "all" | "link_not_paid" | "pending" | "paid"
  search: string; // applied search text ("" = none)
}

const CALL_LIST_VIEW_COLUMNS = `${CALL_LIST_COLUMNS}, lead_id, lead_tag, follow_up_status, lead_status, link_sent_at, payment_status, payment_marked_at, payment_marked_by, payment_reminder_count, last_payment_reminder_at, payment_reminder_snooze_until`;

// A search worth running: 3+ characters, or 4+ digits of a phone number.
export function isRealSearch(text: string): boolean {
  const t = text.trim();
  return t.replace(/\D/g, "").length >= 4 || t.replace(/[^\p{L}\p{N}]/gu, "").length >= 3;
}

function applyCallQuery(q: any, query: ParentCallingCallQuery): any {
  let out = q;
  if (query.callTag !== "all") out = out.eq("outcome_tag", query.callTag);
  if (query.leadTag !== "all") out = out.eq("lead_tag", query.leadTag);
  if (query.leadStatus !== "all") out = out.eq("lead_status", query.leadStatus);
  if (query.payment === "link_not_paid") {
    out = out.in("follow_up_status", ["link_sent", "reminded"]).eq("payment_open", true);
  } else if (query.payment !== "all") {
    out = out.eq("payment_status", query.payment);
  }
  const text = query.search.trim();
  if (text) {
    const digits = text.replace(/\D/g, "");
    if (digits.length >= 4 && /^[\d\s+()-]+$/.test(text)) {
      // Phone in any format: "98765 43", "+91 98765", "098765".
      out = out.ilike("phone_digits", `%${digits.replace(/^0(?=\d{5,})/, "")}%`);
    } else {
      // Characters that would break the filter syntax are dropped.
      const safe = text.replace(/[,()*%\\:"]/g, " ").replace(/\s+/g, " ").trim();
      out = out.or(
        ["parent_name", "child_name", "school_name", "pickup_area"]
          .map((column) => `${column}.ilike.*${safe}*`)
          .join(","),
      );
    }
  }
  return out;
}

export async function getParentCallingCallPage(
  query: ParentCallingCallQuery,
  page: number,
  pageSize: number,
  signal?: AbortSignal,
): Promise<{ rows: ParentCallingCall[]; total: number }> {
  let request = applyCallQuery(
    (supabase as any).from("parent_calling_call_list").select(CALL_LIST_VIEW_COLUMNS, { count: "exact" }),
    query,
  )
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range((page - 1) * pageSize, page * pageSize - 1);
  if (signal) request = request.abortSignal(signal);
  const { data, error, count } = await request;
  if (error) throw error;
  return { rows: (data ?? []) as ParentCallingCall[], total: count ?? 0 };
}

// Every call matching the filters, 1,000 at a time (for the CSV export).
export async function getAllFilteredParentCallingCalls(
  query: ParentCallingCallQuery,
): Promise<ParentCallingCall[]> {
  const rows: ParentCallingCall[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await applyCallQuery(
      (supabase as any).from("parent_calling_call_list").select(CALL_LIST_VIEW_COLUMNS),
      query,
    )
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as ParentCallingCall[]));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

// The four numbers at the top of the page, counted in the database.
export async function getParentCallingStats(): Promise<{
  total: number;
  connected: number;
  hot: number;
  toSend: number;
}> {
  const count = async (build: (q: any) => any) => {
    const { count: n, error } = await build(
      (supabase as any).from("parent_calling_call_list").select("id", { count: "exact", head: true }),
    );
    if (error) throw error;
    return n ?? 0;
  };
  const [total, connected, hot, toSend] = await Promise.all([
    count((q) => q),
    count((q) => q.eq("connectivity_status", "connected")),
    count((q) => q.eq("outcome_tag", "hot_link_sent")),
    count((q) => q.eq("outcome_tag", "hot_link_sent").eq("follow_up_status", "open")),
  ]);
  return { total, connected, hot, toSend };
}

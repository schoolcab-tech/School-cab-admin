import { supabase } from "@/integrations/supabase/client";

// Calling analytics: loads the calls in a date range (light columns only) and works out
// the numbers in the browser. ~4,000 calls in total so far, so this stays quick.

export type RangeKey = "today" | "yesterday" | "3d" | "7d" | "30d" | "all";
export type CallType = "all" | "first" | "followup" | "payment_reminder";

export const RANGE_OPTIONS: { value: RangeKey; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "3d", label: "Last 3 days" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
  { value: "all", label: "All time" },
];

export const CALL_TYPE_OPTIONS: { value: CallType; label: string }[] = [
  { value: "all", label: "All calls" },
  { value: "first", label: "First calls (sheet)" },
  { value: "followup", label: "Follow-up calls" },
  { value: "payment_reminder", label: "Payment reminders" },
];

const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Midnight in India for the day that contains `date`.
function istMidnight(date: Date): Date {
  const ist = date.getTime() + IST_OFFSET_MS;
  return new Date(ist - (ist % DAY_MS) - IST_OFFSET_MS);
}

export function rangeBounds(range: RangeKey, now = new Date()): { from: Date | null; to: Date | null } {
  const today = istMidnight(now);
  switch (range) {
    case "today":
      return { from: today, to: null };
    case "yesterday":
      return { from: new Date(today.getTime() - DAY_MS), to: today };
    case "3d":
      return { from: new Date(today.getTime() - 2 * DAY_MS), to: null };
    case "7d":
      return { from: new Date(today.getTime() - 6 * DAY_MS), to: null };
    case "30d":
      return { from: new Date(today.getTime() - 29 * DAY_MS), to: null };
    default:
      return { from: null, to: null };
  }
}

export function istDayKey(iso: string): string {
  return new Date(Date.parse(iso) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export function istHour(iso: string): number {
  return new Date(Date.parse(iso) + IST_OFFSET_MS).getUTCHours();
}

export interface AnalyticsCall {
  id: string;
  phone: string | null;
  parent_name: string | null;
  created_at: string;
  connectivity_status: string | null;
  duration_sec: number | null;
  outcome_tag: string | null;
  needs_human: string | boolean | null;
  callback_time: string | null;
  call_summary: string | null;
  call_purpose: string | null;
  call_source: string | null;
  payment_claimed: string | null;
  callType: Exclude<CallType, "all">;
  conversation: boolean; // the parent actually spoke (not voicemail, not silence)
}

export interface AnalyticsLead {
  id: string;
  phone: string;
  parent_name: string | null;
  outcome_tag: string | null;
  lead_status: string | null;
  follow_up_status: string | null;
  payment_status: string | null;
  payment_marked_at: string | null;
  link_sent_at: string | null;
}

const PAGE_SIZE = 1000;

async function allPages<T>(build: (from: number, to: number) => any): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
    if (!data || data.length < PAGE_SIZE) return rows;
  }
}

// Same rule as the reports: a connected call where the parent said something that
// isn't a voicemail or call-screening message.
const MACHINE_TEXT =
  /voicemail|record your message|recording this call|being recorded|person is available|message for him|stay on the line|not available/i;

function isConversation(transcript: unknown): boolean {
  if (!Array.isArray(transcript)) return false;
  const userTurns = transcript.filter(
    (t: any) => t?.role === "user" && typeof t?.en_text === "string" && t.en_text.trim() !== "",
  );
  return userTurns.length > 0 && !userTurns.some((t: any) => MACHINE_TEXT.test(t.en_text));
}

function callTypeOf(purpose: string | null, source: string | null): Exclude<CallType, "all"> {
  if (purpose === "payment_reminder" || source === "payment_reminder_dialer") return "payment_reminder";
  if (source === "followup_dialer") return "followup";
  return "first";
}

const CALL_COLUMNS = [
  "id",
  "phone",
  "parent_name",
  "created_at",
  "connectivity_status",
  "duration_sec",
  "outcome_tag",
  "needs_human",
  "callback_time",
  "call_summary",
  "call_purpose:raw_payload->webhook_config->metadata->>call_purpose",
  "call_source:raw_payload->webhook_config->metadata->>source",
  "payment_claimed:agent_variables->>payment_claimed",
].join(",");

export async function getCallingAnalyticsData(range: RangeKey): Promise<{
  calls: AnalyticsCall[];
  leads: AnalyticsLead[];
  from: Date | null;
  to: Date | null;
}> {
  const { from, to } = rangeBounds(range);
  const withRange = (q: any) => {
    let out = q.is("deleted_at", null);
    if (from) out = out.gte("created_at", from.toISOString());
    if (to) out = out.lt("created_at", to.toISOString());
    return out;
  };

  const [calls, transcripts, leads] = await Promise.all([
    allPages<Omit<AnalyticsCall, "callType" | "conversation">>((a, b) =>
      withRange((supabase as any).from("parent_calling_calls").select(CALL_COLUMNS))
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(a, b),
    ),
    // Transcripts only for connected calls: needed to tell a real conversation from
    // voicemail or silence.
    allPages<{ id: string; transcript: unknown }>((a, b) =>
      withRange((supabase as any).from("parent_calling_calls").select("id, transcript"))
        .eq("connectivity_status", "connected")
        .order("id", { ascending: true })
        .range(a, b),
    ),
    allPages<AnalyticsLead>((a, b) =>
      (supabase as any)
        .from("parent_calling_leads")
        .select(
          "id, phone, parent_name, outcome_tag, lead_status, follow_up_status, payment_status, payment_marked_at, link_sent_at",
        )
        .is("deleted_at", null)
        .order("id", { ascending: true })
        .range(a, b),
    ),
  ]);

  const conversationIds = new Set(transcripts.filter((t) => isConversation(t.transcript)).map((t) => t.id));
  return {
    calls: calls.map((c) => ({
      ...c,
      callType: callTypeOf(c.call_purpose, c.call_source),
      conversation: conversationIds.has(c.id),
    })),
    leads,
    from,
    to,
  };
}

import Papa from "papaparse";
import { supabase } from "@/integrations/supabase/client";
import type {
  ParentCallingFollowUp,
  ParentCallingLeadStatus,
  ParentCallingOutcome,
  ParentCallingPaymentStatus,
} from "@/services/parentCallingLeadsService";

// Bulk edit of parent calling leads from a CSV file. Rows are matched to leads by phone.
// A blank cell means "leave as it is". Nothing is created: unknown phones are listed and
// skipped. A parent marked "Do not call" keeps that: the import can change their name and
// payment, but not their tag, lead status, follow-up or reminder date.

export const BULK_EDIT_COLUMNS = [
  "phone",
  "parent_name",
  "lead_tag",
  "lead_status",
  "follow_up_status",
  "payment_status",
  "reminder_snooze_until",
] as const;

export const BULK_EDIT_SAMPLE_URL = "/samples/parent-calling-bulk-edit-sample.csv";

type Field = Exclude<(typeof BULK_EDIT_COLUMNS)[number], "phone">;

export const FIELD_LABELS: Record<Field, string> = {
  parent_name: "Parent name",
  lead_tag: "Hot / Warm",
  lead_status: "Lead status",
  follow_up_status: "Follow-up",
  payment_status: "Payment",
  reminder_snooze_until: "No reminder call before",
};

// Lead table column for each CSV column.
const DB_COLUMN: Record<Field, string> = {
  parent_name: "parent_name",
  lead_tag: "outcome_tag",
  lead_status: "lead_status",
  follow_up_status: "follow_up_status",
  payment_status: "payment_status",
  reminder_snooze_until: "payment_reminder_snooze_until",
};

const key = (v: string) => v.trim().toLowerCase().replace(/[\s-]+/g, "_");

const LEAD_TAGS: Record<string, ParentCallingOutcome> = {
  hot: "hot_link_sent",
  hot_link_sent: "hot_link_sent",
  warm: "warm",
  cold: "cold",
};

const LEAD_STATUSES: Record<string, ParentCallingLeadStatus> = {
  new: "new",
  interested: "interested",
  price_objection: "price_objection",
  callback: "callback",
  not_interested: "not_interested",
  flagged: "flagged",
  do_not_call: "do_not_call",
};

const FOLLOW_UPS: Record<string, ParentCallingFollowUp> = {
  open: "open",
  link_sent: "link_sent",
  reminded: "reminded",
  paid: "converted",
  converted: "converted",
  closed: "closed",
};

const PAYMENTS: Record<string, ParentCallingPaymentStatus> = {
  paid: "paid",
  done: "paid",
  payment_done: "paid",
  not_paid: "not_paid",
  not_done: "not_paid",
  payment_not_done: "not_paid",
};

// 98765 43210, 098765..., +91 98765..., 91-98765... → +919876543210
export function normalizeIndianPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (/e\+/i.test(raw)) return null; // Excel turned it into 9.18E+11: digits are lost
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return normalizeIndianPhone(digits.slice(1));
  if (digits.length === 12 && digits.startsWith("91")) return normalizeIndianPhone(digits.slice(2));
  return null;
}

// 2026-12-28, 28-12-2026 or 28/12/2026 → start of that day in India; "clear" removes it.
function parseSnooze(raw: string): string | null | undefined {
  const v = raw.trim();
  if (key(v) === "clear") return null;
  let y: number, m: number, d: number;
  let match = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) [y, m, d] = [+match[1], +match[2], +match[3]];
  else if ((match = v.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [d, m, y] = [+match[1], +match[2], +match[3]];
  else return undefined;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return new Date(`${y}-${pad(m)}-${pad(d)}T00:00:00+05:30`).toISOString();
}

interface LeadRow {
  id: string;
  phone: string;
  parent_name: string | null;
  outcome_tag: string | null;
  lead_status: string | null;
  follow_up_status: string | null;
  payment_status: string | null;
  payment_reminder_snooze_until: string | null;
  link_sent_at: string | null;
}

export interface BulkChange {
  field: Field;
  from: string | null;
  to: string | null;
}

export interface BulkPlanRow {
  line: number;
  phone: string;
  leadId: string;
  name: string | null;
  changes: BulkChange[];
  blocked: string[]; // fields not changed because the parent is "Do not call"
  update: Record<string, unknown>;
  reopenConverted: boolean;
  setLinkSentAt: boolean;
}

export interface BulkPlan {
  rows: BulkPlanRow[]; // matched leads with at least one change
  unchanged: number;
  unknownPhones: { line: number; phone: string }[];
  invalid: { line: number; reason: string }[];
  missingColumns: string[];
  ignoredColumns: string[];
}

const LEAD_COLUMNS =
  "id, phone, parent_name, outcome_tag, lead_status, follow_up_status, payment_status, payment_reminder_snooze_until, link_sent_at";

async function fetchLeads(phones: string[]): Promise<Map<string, LeadRow>> {
  const byPhone = new Map<string, LeadRow>();
  for (let i = 0; i < phones.length; i += 100) {
    const { data, error } = await (supabase as any)
      .from("parent_calling_leads")
      .select(LEAD_COLUMNS)
      .is("deleted_at", null)
      .in("phone", phones.slice(i, i + 100));
    if (error) throw error;
    for (const lead of (data ?? []) as LeadRow[]) byPhone.set(lead.phone, lead);
  }
  return byPhone;
}

export async function planBulkEdit(csvText: string): Promise<BulkPlan> {
  const parsed = Papa.parse<Record<string, string>>(csvText.replace(/^\uFEFF/, ""), {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (h) => key(h),
  });
  const headers = parsed.meta.fields ?? [];
  const plan: BulkPlan = {
    rows: [],
    unchanged: 0,
    unknownPhones: [],
    invalid: [],
    missingColumns: headers.includes("phone") ? [] : ["phone"],
    ignoredColumns: headers.filter((h) => h && !(BULK_EDIT_COLUMNS as readonly string[]).includes(h)),
  };
  if (plan.missingColumns.length) return plan;

  type Wanted = { line: number; phone: string; values: Partial<Record<Field, string | null>> };
  const wanted: Wanted[] = [];
  const seen = new Map<string, number>();
  parsed.data.forEach((raw, i) => {
    const line = i + 2; // line 1 is the header
    const cell = (f: string) => (raw[f] ?? "").trim();
    const phone = normalizeIndianPhone(cell("phone"));
    if (!phone) {
      plan.invalid.push({
        line,
        reason: /e\+/i.test(cell("phone"))
          ? `Phone "${cell("phone")}" was changed by Excel; format the phone column as Text and type it again`
          : `Phone "${cell("phone")}" is not a valid Indian mobile number`,
      });
      return;
    }
    if (seen.has(phone)) {
      plan.invalid.push({ line, reason: `${phone} is already on line ${seen.get(phone)}; only the first one is used` });
      return;
    }
    seen.set(phone, line);

    const values: Wanted["values"] = {};
    const errors: string[] = [];
    const pick = <T extends string>(field: Field, map: Record<string, T>, help: string) => {
      const v = cell(field);
      if (!v) return;
      const mapped = map[key(v)];
      if (mapped) values[field] = mapped;
      else errors.push(`${FIELD_LABELS[field]} "${v}" (use ${help})`);
    };
    if (cell("parent_name")) values.parent_name = cell("parent_name");
    pick("lead_tag", LEAD_TAGS, "hot, warm or cold");
    pick("lead_status", LEAD_STATUSES, Object.keys(LEAD_STATUSES).join(", "));
    pick("follow_up_status", FOLLOW_UPS, "open, link_sent, reminded, paid or closed");
    pick("payment_status", PAYMENTS, "paid or not_paid");
    if (cell("reminder_snooze_until")) {
      const snooze = parseSnooze(cell("reminder_snooze_until"));
      if (snooze === undefined) {
        errors.push(`Date "${cell("reminder_snooze_until")}" (use YYYY-MM-DD, DD/MM/YYYY or clear)`);
      } else values.reminder_snooze_until = snooze;
    }
    if (errors.length) {
      plan.invalid.push({ line, reason: `Not changed: ${errors.join("; ")}` });
      return;
    }
    wanted.push({ line, phone, values });
  });

  const leads = await fetchLeads(wanted.map((w) => w.phone));
  const { data: auth } = await supabase.auth.getUser();
  const who = auth?.user?.email ?? auth?.user?.id ?? null;
  const now = new Date().toISOString();

  for (const w of wanted) {
    const lead = leads.get(w.phone);
    if (!lead) {
      plan.unknownPhones.push({ line: w.line, phone: w.phone });
      continue;
    }
    const doNotCall = lead.lead_status === "do_not_call" || lead.outcome_tag === "do_not_call";
    const row: BulkPlanRow = {
      line: w.line,
      phone: w.phone,
      leadId: lead.id,
      name: lead.parent_name,
      changes: [],
      blocked: [],
      update: {},
      reopenConverted: false,
      setLinkSentAt: false,
    };
    for (const field of Object.keys(w.values) as Field[]) {
      const to = w.values[field] ?? null;
      const column = DB_COLUMN[field];
      const from = (lead as unknown as Record<string, string | null>)[column] ?? null;
      const same =
        field === "reminder_snooze_until"
          ? (from ? Date.parse(from) : null) === (to ? Date.parse(to) : null)
          : from === to;
      if (same) continue;
      if (doNotCall && field !== "parent_name" && field !== "payment_status") {
        row.blocked.push(FIELD_LABELS[field]);
        continue;
      }
      row.changes.push({ field, from, to });
      row.update[column] = to;
    }
    // Same side effects as the single-row edits on the page.
    if ("payment_status" in row.update) {
      row.update.payment_marked_at = now;
      row.update.payment_marked_by = who;
      if (row.update.payment_status === "paid") row.update.follow_up_status = "converted";
      if (row.update.payment_status === "not_paid" && !("follow_up_status" in row.update)) {
        row.reopenConverted = lead.follow_up_status === "converted" && !doNotCall;
      }
    }
    row.setLinkSentAt = row.update.follow_up_status === "link_sent" && !lead.link_sent_at;
    if (row.changes.length) plan.rows.push(row);
    else if (row.blocked.length) {
      plan.invalid.push({ line: w.line, reason: `${w.phone} is Do not call; not changed: ${row.blocked.join(", ")}` });
    }
    else plan.unchanged++;
  }
  return plan;
}

export interface BulkResult {
  updated: number;
  failed: { phone: string; error: string }[];
}

export async function applyBulkEdit(plan: BulkPlan, fileName: string): Promise<BulkResult> {
  const result: BulkResult = { updated: 0, failed: [] };
  const done: { phone: string; changes: BulkChange[] }[] = [];
  for (const row of plan.rows) {
    const update: Record<string, unknown> = { ...row.update };
    if (row.reopenConverted) update.follow_up_status = "link_sent";
    if (row.setLinkSentAt) update.link_sent_at = new Date().toISOString();
    // Do not call may have been set since the preview: then change only name and payment.
    // (Checked by a fresh read rather than a filter on the columns being updated: an update
    // filtered on a column it changes can come back empty even when it saved.)
    const touchesCalling = row.changes.some((c) =>
      ["lead_tag", "lead_status", "follow_up_status", "reminder_snooze_until"].includes(c.field)
    );
    if (touchesCalling) {
      const { data: current } = await (supabase as any)
        .from("parent_calling_leads")
        .select("lead_status, outcome_tag")
        .eq("id", row.leadId)
        .maybeSingle();
      if (current?.lead_status === "do_not_call" || current?.outcome_tag === "do_not_call") {
        result.failed.push({ phone: row.phone, error: "Now Do not call: not changed" });
        continue;
      }
    }
    const query = (supabase as any).from("parent_calling_leads").update(update).eq("id", row.leadId);
    const { data, error } = await query.select("id");
    if (error) result.failed.push({ phone: row.phone, error: error.message });
    else if (!data?.length) result.failed.push({ phone: row.phone, error: "Lead not found" });
    else {
      result.updated++;
      done.push({ phone: row.phone, changes: row.changes });
    }
  }

  if (done.length) {
    // One audit entry per import, listing every change. A failed log must not hide the import.
    try {
      const { data: auth } = await supabase.auth.getUser();
      const userId = auth?.user?.id;
      if (userId) {
        const { data: roleRow } = await (supabase as any)
          .from("user_roles")
          .select("role")
          .eq("user_id", userId)
          .limit(1)
          .maybeSingle();
        await (supabase as any).from("audit_logs").insert({
          admin_user_id: userId,
          admin_role: roleRow?.role ?? "master_admin",
          action_type: "bulk_edit",
          entity_type: "parent_calling_lead",
          entity_id: null,
          old_value: null,
          new_value: { file: fileName, leads: done },
          notes: `CSV import: ${done.length} parent calling lead(s) changed`,
        });
      }
    } catch (e) {
      console.error("Audit log for CSV import failed", e);
    }
  }
  return result;
}

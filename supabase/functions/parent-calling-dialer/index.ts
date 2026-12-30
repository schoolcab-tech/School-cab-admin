import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { sendPaymentLink } from "../_shared/whatsapp.ts";

// Called by Supabase Cron (job "parent-calling-dialer") every 15 minutes.
// Between 08:00 and 22:00 IST it reads Sheet1 of the leads sheet, and for each
// lead without a call_status it places one Sarvam instant outbound call with
// the Aakash parent-calling agent. It writes call_status / called_at /
// sarvam_attempt_id back to the sheet, and copies call results (filled in by
// parent-calling-webhook) into the call_result column.
//
// Secrets (supabase secrets set ...):
//   SARVAM_API_KEY, SARVAM_ORG_ID, SARVAM_WORKSPACE_ID, SARVAM_APP_ID,
//   SARVAM_APP_VERSION, SARVAM_CONNECTION_ID, SARVAM_AGENT_PHONE_NUMBER,
//   GOOGLE_SERVICE_ACCOUNT_JSON, LEADS_SHEET_ID
// Optional:
//   LEADS_SHEET_TAB (default "Sheet1"), DIALER_MAX_CALLS_PER_RUN (default 10),
//   DIALER_START_AFTER (ISO time; older leads are marked skipped_existing),
//   DIALER_DRY_RUN ("true" = only report who would be called; no calls, no sheet or table changes),
//   FOLLOWUPS_ENABLED ("true" = also place due rows from parent_calling_followups, and send the
//   memory agent variables previous_call_summary / call_count / followup_reason / is_followup on
//   every call. Default off: follow-ups are scheduled by the webhook but nobody is called).
// To call a lead again, type "retry" in its call_status cell.
// POST {"force": true} with the dialer secret skips the 08:00–22:00 check (for testing).
// POST {"force": true, "only_phone": "+9198..."} also limits the run to that one number:
// only its sheet row and its follow-ups are considered, so nobody else is called.

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const env = (k: string) => (Deno.env.get(k) ?? "").trim();

const STATUS_COL = "call_status";
const CALLED_AT_COL = "called_at";
const ATTEMPT_COL = "sarvam_attempt_id";
const RESULT_COL = "call_result";
const OUR_COLS = [STATUS_COL, CALLED_AT_COL, ATTEMPT_COL, RESULT_COL];

const WEBHOOK_URL = `${supabaseUrl}/functions/v1/parent-calling-webhook`;

const dbHeaders = {
  apikey: serviceKey,
  Authorization: `Bearer ${serviceKey}`,
  "Content-Type": "application/json",
};

const db = {
  async get(path: string): Promise<Row[]> {
    const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, { headers: dbHeaders });
    if (!r.ok) throw new Error(`${path.split("?")[0]}: ${await r.text()}`);
    return r.json();
  },
  async send(path: string, method: string, body: unknown, prefer = "return=minimal"): Promise<Row[] | null> {
    const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      method,
      headers: { ...dbHeaders, Prefer: prefer },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${path.split("?")[0]}: ${await r.text()}`);
    const t = await r.text();
    return t ? JSON.parse(t) : null;
  },
  async rpc(name: string): Promise<any> {
    const r = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, { method: "POST", headers: dbHeaders, body: "{}" });
    if (!r.ok) throw new Error(`${name}: ${await r.text()}`);
    return r.json();
  },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ---------- time ----------

function istParts(d = new Date()) {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return { hour: ist.getUTCHours(), minute: ist.getUTCMinutes() };
}

function istString(d = new Date()) {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return ist.toISOString().replace("T", " ").slice(0, 16) + " IST";
}

// Follow-ups go out only 10:00–20:30 IST (a forced run skips this, for testing).
function inFollowupWindow(d = new Date()) {
  const { hour, minute } = istParts(d);
  const mins = hour * 60 + minute;
  return mins >= 10 * 60 && mins <= 20 * 60 + 30;
}

function inCallingWindow(d = new Date()) {
  const { hour, minute } = istParts(d);
  const mins = hour * 60 + minute;
  return mins >= 8 * 60 && mins <= 22 * 60 + 5; // 08:00 to the 22:00 run
}

// ---------- Google Sheets (service account) ----------

function b64url(data: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function googleToken(): Promise<string> {
  const sa = JSON.parse(env("GOOGLE_SERVICE_ACCOUNT_JSON"));
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const pem = String(sa.private_key).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${b64url(sig)}`,
    }),
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`Google token: ${JSON.stringify(body)}`);
  return body.access_token;
}

function colLetter(index: number) {
  let n = index + 1;
  let s = "";
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

class Sheet {
  updates: { range: string; values: string[][] }[] = [];
  constructor(private token: string, private id: string, private tab: string) {}

  private url(path: string) {
    return `https://sheets.googleapis.com/v4/spreadsheets/${this.id}/${path}`;
  }

  async read(): Promise<string[][]> {
    const range = encodeURIComponent(`${this.tab}!A1:ZZ`);
    const r = await fetch(this.url(`values/${range}?valueRenderOption=FORMATTED_VALUE`), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const body = await r.json();
    if (!r.ok) throw new Error(`Sheet read: ${JSON.stringify(body)}`);
    return (body.values ?? []) as string[][];
  }

  maxCol = -1;

  set(rowIndex: number, colIndex: number, value: string) {
    this.maxCol = Math.max(this.maxCol, colIndex);
    this.updates.push({ range: `${this.tab}!${colLetter(colIndex)}${rowIndex + 1}`, values: [[value]] });
  }

  // A new tab has only 26 columns (A–Z). Add columns so our four fit after the last one.
  private async ensureColumns(count: number) {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${this.id}?fields=sheets.properties`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const body = await r.json();
    if (!r.ok) throw new Error(`Sheet properties: ${JSON.stringify(body)}`);
    const props = (body.sheets ?? []).map((x: Row) => x.properties).find((x: Row) => x.title === this.tab);
    if (!props) throw new Error(`Sheet tab not found: ${this.tab}`);
    const have = Number(props.gridProperties?.columnCount ?? 0);
    if (have >= count) return;
    const u = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${this.id}:batchUpdate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: [{ appendDimension: { sheetId: props.sheetId, dimension: "COLUMNS", length: count - have } }],
      }),
    });
    if (!u.ok) throw new Error(`Sheet add columns: ${await u.text()}`);
  }

  async flush() {
    if (!this.updates.length) return;
    if (this.maxCol >= 26) await this.ensureColumns(this.maxCol + 1);
    const r = await fetch(this.url("values:batchUpdate"), {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ valueInputOption: "RAW", data: this.updates }),
    });
    if (!r.ok) throw new Error(`Sheet write: ${await r.text()}`);
    this.updates = [];
  }
}

// ---------- leads ----------

function normalizePhone(raw: string): string | null {
  const cleaned = raw.replace(/^p:/i, "").trim();
  if (/test lead|dummy/i.test(cleaned)) return null;
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits[2])) return `+${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `+91${digits.slice(1)}`;
  return null;
}

function firstName(full: string): string {
  const s = full.trim();
  if (!s || /test lead|dummy/i.test(s)) return "";
  // Skip titles so "CA Rohit Kumar" becomes "Rohit", not "Ca".
  const TITLES = /^(ca|cs|dr|mr|mrs|ms|miss|er|adv|prof|shri|smt|sri)\.?$/i;
  const words = s.split(/\s+/);
  const word = words.find((w) => !TITLES.test(w)) ?? words[0];
  // Title-case so the agent says "Tanushree ji", not "TANUSHREE ji".
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function leadSource(platform: string): string {
  const p = platform.trim().toLowerCase();
  if (p === "fb") return "Facebook ad";
  if (p === "ig") return "Instagram ad";
  return p ? `${p} ad` : "Meta ad";
}

// The cold-call greeting, also sent as the agent variable opening_line so the agent's
// greeting can be just {opening_line} and change on follow-ups.
const COLD_GREETING =
  "Hi, Aakash this side, calling from SchoolCab. You must be looking for a safe and reliable school-commute partner for your child, and that is why I have called you. Is it a good time?";

// Follow-up opening. The platform plays the agent's greeting itself, so a
// follow-up with notes from an earlier conversation replaces it here instead of
// replaying the cold-call greeting. No notes (never connected): normal greeting.
function followupGreeting(reason: string, parentName: string, summary: string, lateMin = 0): string | null {
  if (!summary.trim()) return null;
  const hi = parentName ? `Hi ${parentName} ji` : "Hi";
  // "around this time" only if the call is going out close to the time they asked for.
  if (reason === "callback_requested" && lateMin <= 60) {
    return `${hi}, Aakash this side from SchoolCab. You had asked me to call you back around this time. Is it a good time now?`;
  }
  return `${hi}, Aakash this side from SchoolCab. We spoke earlier about your child's school commute. Is it a good time now?`;
}

async function placeCall(phone: string, agentVariables: Row, metadata: Row, initialBotMessage: string | null = null) {
  const url = `https://apps.sarvam.ai/api/outbounds/v1/orgs/${env("SARVAM_ORG_ID")}/workspaces/${
    env("SARVAM_WORKSPACE_ID")
  }/outbounds`;
  const body = {
    app_config: {
      app_id: env("SARVAM_APP_ID"),
      app_version: Number(env("SARVAM_APP_VERSION")),
      connection_config: {
        connection_id: env("SARVAM_CONNECTION_ID"),
        agent_phone_number: env("SARVAM_AGENT_PHONE_NUMBER"),
      },
      agent_variables: agentVariables,
      ...(initialBotMessage ? { app_overrides: { initial_bot_message: initialBotMessage } } : {}),
    },
    user_config: { user_phone_number: phone },
    webhook_config: {
      url: WEBHOOK_URL,
      metadata: { user_phone_number: phone, ...metadata },
    },
  };
  const r = await fetch(url, {
    method: "POST",
    headers: { "X-API-Key": env("SARVAM_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Sarvam ${r.status}: ${text.slice(0, 500)}`);
  const parsed = JSON.parse(text);
  if (!parsed.attempt_id) throw new Error(`Sarvam: no attempt_id in ${text.slice(0, 200)}`);
  return String(parsed.attempt_id);
}

// ---------- payment reminders ----------
// POST {"mode": "payment_reminder"} (cron "parent-calling-payment-reminder", 11:00 IST daily).
// Calls hot leads who were sent the payment link at least 20 hours ago and are not marked
// paid, at most once a day and PAYMENT_REMINDER_MAX times in all. Only while the secret
// PAYMENT_REMINDER_ENABLED is "true" (a forced only_phone test skips that switch and the
// 10:00–20:30 window, but not the other rules unless "force" is set).
// Optional secrets: PAYMENT_REMINDER_MAX (default 7), PAYMENT_REMINDER_MAX_PER_RUN (default 30).
// The agent must have the variable call_purpose (Sarvam may refuse calls with unknown variables).

function istDate(d: Date) {
  return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

// Call notes for the agent, without lines that quote the agent itself or bracketed notes:
// older notes copied the agent's lines, and the agent then repeats them word for word.
function cleanNotes(summary: string): string {
  return summary
    .split("\n")
    .filter((l) => !/^\s*Aakash:/.test(l) && !/^\s*Last lines:\s*$/.test(l))
    .map((l) => l.replace(/\([^)]*\)/g, "").trimEnd())
    .filter((l) => l.trim())
    .join("\n")
    .slice(0, 1400);
}

// Sarvam plays the greeting (opening_line) as fixed audio, and the agent's LLM does not
// count it as something it said: with the full reminder as the greeting, Aakash kept
// greeting again on every turn. So the greeting is only a short "Hello … ji?", and the
// prompt has Aakash say the payment reminder himself as his first reply (then it is in
// his own history and he moves on).
function paymentReminderOpening(parentName: string, _sentAt: Date | null): string {
  return parentName ? `Hello ${parentName} ji?` : "Hello?";
}

// retryBusy ({"retry_busy": true}): only parents whose reminder call today was busy, up to
// PAYMENT_REMINDER_BUSY_TRIES calls in a day (default 3), at least 4 hours apart. A day's
// retries use up one reminder, not several.
// One-day campaign, one number at a time (force + only_phone): "send_link" WhatsApps the
// payment link to a lead who never got it and marks it sent; "any_lead" lets a reminder go
// to a lead who has the link but is not tagged hot. Do-not-call, not interested and paid
// leads are still skipped.
async function sendCampaignLink(phone: string): Promise<Response> {
  const enc = encodeURIComponent(phone);
  const [lead] = await db.get(
    `parent_calling_leads?select=id,outcome_tag,lead_status,payment_status,follow_up_status,link_sent_at&deleted_at=is.null&phone=eq.${enc}&limit=1`,
  );
  const reason = !lead
    ? "no_lead"
    : lead.link_sent_at
    ? "link_already_sent"
    : lead.outcome_tag === "do_not_call" || ["do_not_call", "not_interested"].includes(lead.lead_status)
    ? "dnc_or_not_interested"
    : ["paid", "pending"].includes(lead.payment_status) || ["converted", "closed"].includes(lead.follow_up_status)
    ? "paid_or_closed"
    : null;
  if (reason) return json({ ok: true, mode: "send_link", phone, sent: false, reason });
  const send = await sendPaymentLink(phone.replace(/\D/g, ""));
  if (send.sent) {
    await db.send(`parent_calling_leads?id=eq.${lead.id}`, "PATCH", {
      follow_up_status: "link_sent",
      link_sent_at: new Date().toISOString(),
    });
  }
  return json({ ok: true, mode: "send_link", phone, ...send });
}

async function paymentReminders(force: boolean, onlyPhone: string | null, retryBusy = false, anyLead = false): Promise<Response> {
  const enabled = env("PAYMENT_REMINDER_ENABLED").toLowerCase() === "true";
  if (!enabled && !(force && onlyPhone)) {
    return json({ ok: true, mode: "payment_reminder", skipped: "PAYMENT_REMINDER_ENABLED is not true", at: istString() });
  }
  if (!force && !inFollowupWindow()) {
    return json({ ok: true, mode: "payment_reminder", skipped: "outside 10:00–20:30 IST", at: istString() });
  }
  const missing = [
    "SARVAM_API_KEY", "SARVAM_ORG_ID", "SARVAM_WORKSPACE_ID", "SARVAM_APP_ID",
    "SARVAM_APP_VERSION", "SARVAM_CONNECTION_ID", "SARVAM_AGENT_PHONE_NUMBER",
  ].filter((k) => !env(k));
  if (missing.length) return json({ error: `Missing secrets: ${missing.join(", ")}` }, 500);

  const dryRun = env("DIALER_DRY_RUN").toLowerCase() === "true";
  const maxTotal = Number(env("PAYMENT_REMINDER_MAX") || "7") || 7;
  const maxPerRun = Number(env("PAYMENT_REMINDER_MAX_PER_RUN") || "30") || 30;
  const busyTries = Number(env("PAYMENT_REMINDER_BUSY_TRIES") || "3") || 3;
  const followupsEnabled = env("FOLLOWUPS_ENABLED").toLowerCase() === "true";
  const openingLineVar = env("OPENING_LINE_VAR").toLowerCase() === "true";
  const now = new Date();
  const today = istDate(now);
  const linkBefore = new Date(now.getTime() - 20 * 3_600_000).toISOString();

  // Link sent (hot or warm) at least 20 hours ago, not marked paid or "says paid", still open to calls.
  const leads = await db.get(
    "parent_calling_leads?select=id,phone,parent_name,child_name,outcome_tag,lead_status,follow_up_status," +
      "link_sent_at,payment_status,payment_reminder_count,last_payment_reminder_at,payment_reminder_snooze_until" +
      "&deleted_at=is.null&follow_up_status=in.(link_sent,reminded)" +
      "&or=(payment_status.is.null,payment_status.eq.not_paid)" +
      (force && onlyPhone ? "" : `&link_sent_at=lte.${encodeURIComponent(linkBefore)}`) +
      `&payment_reminder_count=${retryBusy ? "lte" : "lt"}.${maxTotal}` +
      (retryBusy ? `&last_payment_reminder_at=gte.${encodeURIComponent(`${today}T00:00:00+05:30`)}` : "") +
      (onlyPhone ? `&phone=eq.${encodeURIComponent(onlyPhone)}` : "") +
      // Longest-waiting first, so nobody is starved when a run hits its limit.
      "&order=last_payment_reminder_at.asc.nullsfirst,link_sent_at.asc&limit=500",
  );

  // Hot = the lead is tagged hot now, or any call with this parent was tagged hot.
  const phones = leads.map((l) => l.phone).filter(Boolean);
  const hotPhones = new Set<string>();
  for (let i = 0; i < phones.length; i += 100) {
    const chunk = phones.slice(i, i + 100).map((p) => `"${p}"`).join(",");
    const rows = await db.get(
      `parent_calling_calls?select=phone&outcome_tag=eq.hot_link_sent&deleted_at=is.null&phone=in.(${encodeURIComponent(chunk)})`,
    );
    for (const r of rows) hotPhones.add(r.phone);
  }

  const results: Row[] = [];
  const calledThisRun = new Set<string>();
  let calls = 0;
  for (const l of leads) {
    const phone = normalizePhone(String(l.phone ?? ""));
    const skip = (reason: string) => results.push({ phone: l.phone, status: reason });
    if (!phone) { skip("skipped_invalid_phone"); continue; }
    if (calledThisRun.has(phone)) { skip("skipped_called_this_run"); continue; }
    if (!anyLead && l.outcome_tag !== "hot_link_sent" && !hotPhones.has(l.phone)) { skip("skipped_not_hot"); continue; }
    if (l.outcome_tag === "do_not_call" || (!anyLead && l.outcome_tag === "invalid") || ["do_not_call", "not_interested"].includes(l.lead_status)) {
      skip("skipped_dnc_or_not_interested");
      continue;
    }
    if (retryBusy) {
      const todays = await db.get(
        `parent_calling_calls?select=connectivity_status&phone=eq.${encodeURIComponent(phone)}` +
          `&created_at=gte.${encodeURIComponent(`${today}T00:00:00+05:30`)}` +
          "&raw_payload->webhook_config->metadata->>source=eq.payment_reminder_dialer&order=created_at.desc",
      );
      if (todays[0]?.connectivity_status !== "busy") { skip("skipped_not_busy"); continue; }
      if (todays.length >= busyTries) { skip("skipped_busy_tries_used"); continue; }
    }
    if (!force && !retryBusy && l.last_payment_reminder_at && istDate(new Date(l.last_payment_reminder_at)) === today) {
      skip("skipped_already_today");
      continue;
    }
    // The parent asked to be called later: wait until that day (a forced test ignores it).
    if (!force && l.payment_reminder_snooze_until && istDate(new Date(l.payment_reminder_snooze_until)) > today) {
      skip(`snoozed_until_${istDate(new Date(l.payment_reminder_snooze_until))}`);
      continue;
    }
    if (calls >= maxPerRun) { skip("waiting_run_limit"); continue; }

    const enc = encodeURIComponent(phone);
    const [dnc, recent, queued, swept] = await Promise.all([
      db.get(`parent_calling_leads?select=id&phone=eq.${enc}&outcome_tag=eq.do_not_call&limit=1`),
      // Talked to (or rung) in the last 4 hours: leave it for tomorrow.
      force ? Promise.resolve([]) : db.get(
        `parent_calling_calls?select=id&phone=eq.${enc}&created_at=gte.${encodeURIComponent(new Date(now.getTime() - 4 * 3_600_000).toISOString())}&limit=1`,
      ),
      // A regular follow-up in flight or due within the hour takes priority.
      db.get(
        `parent_calling_followups?select=id&phone=eq.${enc}&or=(status.eq.calling,and(status.eq.pending,due_at.lte.${
          encodeURIComponent(new Date(now.getTime() + 3_600_000).toISOString())
        }))&limit=1`,
      ),
      // The daily sweep already called this parent today: one call a day across all runs.
      force ? Promise.resolve([]) : db.get(`parent_calling_sweep?select=id&sweep_date=eq.${today}&phone=eq.${enc}&limit=1`),
    ]);
    if (dnc.length) { skip("skipped_dnc"); continue; }
    if (swept.length) { skip("skipped_swept_today"); continue; }
    if (recent.length) { skip("skipped_called_last_4h"); continue; }
    if (queued.length) { skip("skipped_followup_due"); continue; }

    const parentName = firstName(String(l.parent_name ?? ""));
    const opening = paymentReminderOpening(parentName, l.link_sent_at ? new Date(l.link_sent_at) : null);
    if (dryRun) {
      results.push({ phone, status: "would_call", reminder_no: (l.payment_reminder_count ?? 0) + 1, opening });
      calls++;
      continue;
    }

    // Claim: only if nobody else stamped it today (another run).
    const claimFilter = force
      ? ""
      : retryBusy
      ? `&last_payment_reminder_at=eq.${encodeURIComponent(l.last_payment_reminder_at)}`
      : `&or=(last_payment_reminder_at.is.null,last_payment_reminder_at.lt.${encodeURIComponent(`${today}T00:00:00+05:30`)})`;
    const claimed = await db.send(
      `parent_calling_leads?id=eq.${l.id}${claimFilter}`,
      "PATCH",
      { last_payment_reminder_at: now.toISOString(), payment_reminder_count: (l.payment_reminder_count ?? 0) + (retryBusy ? 0 : 1) },
      "return=representation",
    );
    if (!claimed?.length) {
      // The update can save and still return no row, because it changes the column it
      // filters on. Our own stamp on the lead means the claim is ours.
      const [row] = await db.get(`parent_calling_leads?select=last_payment_reminder_at&id=eq.${l.id}`);
      if (!row?.last_payment_reminder_at || Date.parse(row.last_payment_reminder_at) !== now.getTime()) {
        skip("skipped_claimed_by_other_run");
        continue;
      }
    }

    calls++;
    calledThisRun.add(phone);
    try {
      const mem = followupsEnabled
        ? (await db.get(
          `parent_calling_memory?select=summary,call_count,last_variables&phone=eq.${enc}`,
        ))[0] ?? {}
        : {};
      const vars: Row = {
        parent_name: parentName,
        child_name: String(mem.last_variables?.child_name ?? l.child_name ?? ""),
        lead_source: "",
        call_purpose: "payment_reminder",
      };
      if (followupsEnabled) {
        // is_followup stays "no": the follow-up rules in the prompt are about saying an
        // opening, and this call's opening is already sent as the first message below.
        Object.assign(vars, {
          previous_call_summary: cleanNotes(String(mem.summary ?? "")),
          call_count: String(mem.call_count ?? 0),
          followup_reason: "",
          is_followup: "no",
        });
      }
      if (openingLineVar) vars.opening_line = opening;
      const attemptId = await placeCall(phone, vars, {
        source: "payment_reminder_dialer",
        call_purpose: "payment_reminder",
        lead_id: l.id,
        reminder_no: (l.payment_reminder_count ?? 0) + 1,
        parent_name: parentName,
      }, opening);
      results.push({ phone, status: "called", attemptId, reminder_no: (l.payment_reminder_count ?? 0) + 1 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Payment reminder call failed", phone.slice(-4), message);
      // Not placed: give the count back so a Sarvam error does not use up a reminder.
      await db.send(`parent_calling_leads?id=eq.${l.id}`, "PATCH", {
        payment_reminder_count: l.payment_reminder_count ?? 0,
        last_payment_reminder_at: l.last_payment_reminder_at ?? null,
      }).catch(() => {});
      results.push({ phone, status: "failed", error: message.slice(0, 300) });
    }
  }

  return json({ ok: true, mode: "payment_reminder", at: istString(), dryRun, enabled, candidates: leads.length, calls, results });
}

// ---------- Daily sweep (mode name "sunday_sweep" kept) ----------
// POST {"mode": "sunday_sweep"} (cron "parent-calling-sunday-sweep", every day from 10:30 IST,
// every 5 minutes). Calls every lead that can be called, at most once a day:
//   - skipped: do not call, not interested, paid or "says paid", not serviceable, test
//     numbers, invalid numbers, and anyone already called today by another run;
//   - waits for snoozes (payment_reminder_snooze_until) and booked follow-ups / callbacks;
//   - payment reminders stop at PAYMENT_REMINDER_MAX (default 7) and count towards it;
//     other calls stop after SWEEP_MAX_CALLS (default 10) sweep calls in all;
//   - flow: payment reminder for unpaid leads that were sent the link or tagged hot;
//     otherwise a normal follow-up call (or a cold call if we never spoke).
// SWEEP_MAX_PER_RUN calls per run (default 10, so Sarvam's channel limit is not hit).
// When the first round is done, from 16:00 IST: one retry for each number that was busy.
// A Sarvam error stops the run (402 Insufficient Balance: the sweep stops for the day).
// Optional secrets: SWEEP_ENABLED ("false" turns it off), SWEEP_EXCLUDE_PHONES (comma list).
const SWEEP_TEST_PHONES = ["+919060438347", "+919560029986"];

async function sundaySweep(force: boolean, onlyPhone: string | null): Promise<Response> {
  const now = new Date();
  const today = istDate(now);
  const out = (extra: Row) => json({ ok: true, mode: "sunday_sweep", at: istString(), sweep_date: today, ...extra });
  if (env("SWEEP_ENABLED").toLowerCase() === "false" && !(force && onlyPhone)) return out({ skipped: "SWEEP_ENABLED is false" });
  if (!force && !inFollowupWindow(now)) return out({ skipped: "outside 10:00–20:30 IST" });
  const missing = [
    "SARVAM_API_KEY", "SARVAM_ORG_ID", "SARVAM_WORKSPACE_ID", "SARVAM_APP_ID",
    "SARVAM_APP_VERSION", "SARVAM_CONNECTION_ID", "SARVAM_AGENT_PHONE_NUMBER",
  ].filter((k) => !env(k));
  if (missing.length) return json({ error: `Missing secrets: ${missing.join(", ")}` }, 500);

  const dayStart = encodeURIComponent(`${today}T00:00:00+05:30`);
  const maxPerRun = Number(env("SWEEP_MAX_PER_RUN") || "10") || 10;
  const openingLineVar = env("OPENING_LINE_VAR").toLowerCase() === "true";
  const exclude = new Set([
    ...SWEEP_TEST_PHONES,
    ...env("SWEEP_EXCLUDE_PHONES").split(",").map((p) => normalizePhone(p) ?? "").filter(Boolean),
  ]);

  // A 402 earlier today: stop for the day (top up, then delete the failed row or run with force).
  const stopped = await db.get(
    `parent_calling_sweep?select=id,error&sweep_date=eq.${today}&status=eq.failed&error=ilike.*402*&limit=1`,
  );
  if (stopped.length && !force) return out({ skipped: "stopped_insufficient_balance", error: stopped[0].error });

  const maxReminders = Number(env("PAYMENT_REMINDER_MAX") || "7") || 7;
  const maxSweepCalls = Number(env("SWEEP_MAX_CALLS") || "10") || 10;
  const [leads, sweepRows, todaysCalls, sweepCounts, openFollowups] = await Promise.all([
    db.get(
      "parent_calling_leads?select=id,phone,parent_name,child_name,outcome_tag,lead_status,follow_up_status,link_sent_at,payment_status," +
        "payment_reminder_count,payment_reminder_snooze_until" +
        "&deleted_at=is.null&order=created_at.asc&limit=5000" +
        (onlyPhone ? `&phone=eq.${encodeURIComponent(onlyPhone)}` : ""),
    ),
    db.get(`parent_calling_sweep?select=phone,kind,status,attempt_id&sweep_date=eq.${today}&limit=10000`),
    db.get(
      `parent_calling_calls?select=phone,attempt_id,connectivity_status,raw_payload->webhook_config->metadata->>source` +
        `&created_at=gte.${dayStart}&deleted_at=is.null&limit=10000`,
    ),
    // One row per phone: sweep calls placed on any day (view parent_calling_sweep_counts).
    db.get("parent_calling_sweep_counts?select=phone,calls&limit=10000"),
    db.get("parent_calling_followups?select=phone,due_at&status=in.(pending,calling)&limit=10000"),
  ]);
  const sweepCallsByPhone = new Map(sweepCounts.map((r) => [r.phone, Number(r.calls ?? 0)]));
  const followupPhones = new Set(openFollowups.map((r) => r.phone));
  const swept = new Set(sweepRows.filter((r) => r.kind === "first").map((r) => r.phone));
  const retried = new Set(sweepRows.filter((r) => r.kind === "busy_retry").map((r) => r.phone));
  const calledToday = new Set(todaysCalls.filter((c) => c.source !== "sunday_sweep").map((c) => c.phone));
  const statusByAttempt = new Map(todaysCalls.map((c) => [c.attempt_id, c.connectivity_status]));

  // Hot = the lead is tagged hot, or any call with this parent was tagged hot.
  const hotPhones = new Set<string>(
    (await db.get("parent_calling_calls?select=phone&outcome_tag=eq.hot_link_sent&deleted_at=is.null&limit=10000"))
      .map((r) => r.phone),
  );

  type Pick = { lead: Row; phone: string; flow: "payment_reminder" | "followup" | "cold"; kind: "first" | "busy_retry" };
  const skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const firstRound: Pick[] = [];
  const retryRound: Pick[] = [];
  const memCounts = new Map<string, number>();
  for (const l of leads) {
    const phone = normalizePhone(String(l.phone ?? ""));
    if (!phone) { skip("invalid_number"); continue; }
    if (exclude.has(phone)) { skip("test_number"); continue; }
    if (l.outcome_tag === "do_not_call" || l.lead_status === "do_not_call") { skip("do_not_call"); continue; }
    if (l.lead_status === "not_interested") { skip("not_interested"); continue; }
    if (l.payment_status === "paid" || l.follow_up_status === "converted") { skip("paid"); continue; }
    if (l.payment_status === "pending") { skip("says_paid"); continue; }
    if (l.outcome_tag === "not_serviceable") { skip("not_serviceable"); continue; }
    const paymentOpen = !l.payment_status || l.payment_status === "not_paid";
    const payFlow = paymentOpen && (l.follow_up_status === "link_sent" || l.follow_up_status === "reminded" ||
      l.outcome_tag === "hot_link_sent" || hotPhones.has(l.phone));
    const pick: Pick = { lead: l, phone, flow: payFlow ? "payment_reminder" : "followup", kind: "first" };
    if (!swept.has(phone)) {
      if (!force && l.payment_reminder_snooze_until && istDate(new Date(l.payment_reminder_snooze_until)) > today) {
        skip("snoozed_callback_date"); continue;
      }
      if (followupPhones.has(phone)) { skip("followup_or_callback_booked"); continue; }
      if (payFlow && Number(l.payment_reminder_count ?? 0) >= maxReminders) { skip("payment_reminder_cap"); continue; }
      if (!payFlow && (sweepCallsByPhone.get(phone) ?? 0) >= maxSweepCalls) { skip("sweep_call_cap"); continue; }
    }
    if (swept.has(phone)) {
      // Already called in this sweep: one retry if that call was busy.
      const first = sweepRows.find((r) => r.phone === phone && r.kind === "first");
      if (!retried.has(phone) && first?.status === "called" && statusByAttempt.get(first.attempt_id) === "busy") {
        retryRound.push({ ...pick, kind: "busy_retry" });
      } else skip("done_today");
      continue;
    }
    if (calledToday.has(phone)) { skip("called_today_already"); continue; }
    firstRound.push(pick);
  }

  const { hour } = istParts(now);
  const queue = firstRound.length ? firstRound : hour >= 16 || force ? retryRound : [];
  const results: Row[] = [];
  let calls = 0;
  let stopReason: string | null = null;
  for (const p of queue) {
    if (calls >= maxPerRun) break;
    // Claim: one row per number, Sunday and kind (unique), so parallel runs never double-call.
    try {
      await db.send("parent_calling_sweep", "POST", {
        sweep_date: today, phone: p.phone, lead_id: p.lead.id, flow: p.flow, kind: p.kind, status: "calling",
      });
    } catch {
      continue; // claimed by another run
    }
    calls++;
    const enc = encodeURIComponent(p.phone);
    const mem = (await db.get(
      `parent_calling_memory?select=summary,call_count,full_name,last_variables&phone=eq.${enc}`,
    ))[0] ?? {};
    const parentName = firstName(String(p.lead.parent_name ?? mem.full_name ?? ""));
    const childName = String(mem.last_variables?.child_name ?? p.lead.child_name ?? "");
    let flow = p.flow;
    if (flow === "followup" && !(Number(mem.call_count ?? 0) > 0 && String(mem.summary ?? "").trim())) flow = "cold";
    try {
      let attemptId: string;
      if (flow === "payment_reminder") {
        const opening = paymentReminderOpening(parentName, null);
        attemptId = await placeCall(p.phone, {
          parent_name: parentName,
          child_name: childName,
          lead_source: "",
          call_purpose: "payment_reminder",
          previous_call_summary: cleanNotes(String(mem.summary ?? "")),
          call_count: String(mem.call_count ?? 0),
          followup_reason: "",
          is_followup: "no",
          ...(openingLineVar ? { opening_line: opening } : {}),
        }, {
          source: "sunday_sweep", call_purpose: "payment_reminder", lead_id: p.lead.id,
          sweep_kind: p.kind, parent_name: parentName,
        }, opening);
      } else {
        const opening = flow === "followup" ? followupGreeting("sunday_sweep", parentName, String(mem.summary ?? "")) : null;
        attemptId = await placeCall(p.phone, {
          parent_name: parentName,
          child_name: childName,
          lead_source: "",
          previous_call_summary: flow === "followup" ? String(mem.summary ?? "") : "",
          call_count: String(mem.call_count ?? 0),
          followup_reason: flow === "followup" ? "sunday_sweep" : "",
          is_followup: flow === "followup" ? "yes" : "no",
          ...(openingLineVar ? { opening_line: opening ?? COLD_GREETING } : {}),
        }, { source: "sunday_sweep", lead_id: p.lead.id, sweep_kind: p.kind, sweep_flow: flow, parent_name: parentName }, opening);
      }
      await db.send(
        `parent_calling_sweep?sweep_date=eq.${today}&phone=eq.${enc}&kind=eq.${p.kind}`,
        "PATCH",
        { status: "called", attempt_id: attemptId, flow },
      );
      if (flow === "payment_reminder") {
        // Counts towards the reminder cap; a busy retry does not count again.
        await db.send(`parent_calling_leads?id=eq.${p.lead.id}`, "PATCH", {
          last_payment_reminder_at: new Date().toISOString(),
          payment_reminder_count: Number(p.lead.payment_reminder_count ?? 0) + (p.kind === "first" ? 1 : 0),
        }).catch((e) => console.error("sweep reminder count", e));
      }
      results.push({ phone: p.phone, flow, kind: p.kind, status: "called", attemptId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Sunday sweep call failed", p.phone.slice(-4), message);
      if (/Sarvam 429/.test(message)) {
        // Too many calls at once: free the number for the next run and stop this one.
        await db.send(`parent_calling_sweep?sweep_date=eq.${today}&phone=eq.${enc}&kind=eq.${p.kind}`, "DELETE", null)
          .catch(() => {});
        results.push({ phone: p.phone, status: "busy_channels_retry_next_run" });
        stopReason = "sarvam_429_active_channels";
        break;
      }
      await db.send(
        `parent_calling_sweep?sweep_date=eq.${today}&phone=eq.${enc}&kind=eq.${p.kind}`,
        "PATCH",
        { status: "failed", error: message.slice(0, 500) },
      ).catch(() => {});
      results.push({ phone: p.phone, flow, status: "failed", error: message.slice(0, 300) });
      if (/Sarvam 40[123]/.test(message) || /insufficient/i.test(message)) {
        stopReason = `sarvam_error: ${message.slice(0, 200)}`;
        break;
      }
    }
  }

  const byFlow = (list: Pick[]) =>
    list.reduce((acc: Row, p) => ({ ...acc, [p.flow]: (acc[p.flow] ?? 0) + 1 }), {});
  return out({
    first_round_left: firstRound.length - results.filter((r) => r.kind === "first" && r.status === "called").length,
    first_round_by_flow: byFlow(firstRound),
    busy_retries_waiting: retryRound.length,
    skipped,
    calls,
    stop: stopReason,
    results,
  });
}

// ---------- main ----------

async function handle(req: Request): Promise<Response> {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let secret: string | null;
  try {
    secret = await db.rpc("parent_calling_dialer_secret");
  } catch (err) {
    console.error(err);
    return json({ error: "Could not read dialer secret" }, 500);
  }
  if (!secret || req.headers.get("x-dialer-secret") !== secret) {
    return json({ error: "Unauthorized" }, 401);
  }

  const reqBody = await req.json().catch(() => ({}));
  const force = reqBody?.force === true;
  const onlyPhone = typeof reqBody?.only_phone === "string" ? normalizePhone(reqBody.only_phone) : null;
  if (reqBody?.only_phone && !onlyPhone) return json({ error: "only_phone is not a valid Indian mobile number" }, 400);
  if (reqBody?.mode === "send_link") {
    if (!force || !onlyPhone) return json({ error: "send_link needs force and only_phone" }, 400);
    return await sendCampaignLink(onlyPhone);
  }
  if (reqBody?.mode === "sunday_sweep") {
    return await sundaySweep(force, onlyPhone);
  }
  if (reqBody?.mode === "payment_reminder") {
    const anyLead = force && !!onlyPhone && reqBody?.any_lead === true;
    return await paymentReminders(force, onlyPhone, reqBody?.retry_busy === true, anyLead);
  }
  if (!force && !inCallingWindow()) {
    return json({ ok: true, skipped: "outside 08:00–22:00 IST", at: istString() });
  }
  // {"tab": "Link Pending Calls"}: work through another tab of the same file. Numbers the
  // dialer called before are called again there (not skipped_duplicate); do-not-call is
  // still skipped, and anyone called in the last 24 hours or with a follow-up queued
  // waits for a later run. Follow-ups are placed only by the main run (no "tab").
  // Dialling from such a tab needs LINK_PENDING_ENABLED=true (or a forced only_phone test).
  const tabParam = typeof reqBody?.tab === "string" && reqBody.tab.trim() ? reqBody.tab.trim() : null;
  const recallTab = !!tabParam && tabParam !== (env("LEADS_SHEET_TAB") || "Sheet1");
  if (recallTab && env("LINK_PENDING_ENABLED").toLowerCase() !== "true" && !(force && onlyPhone)) {
    return json({ ok: true, skipped: "LINK_PENDING_ENABLED is not true", tab: tabParam, at: istString() });
  }

  const missing = [
    "SARVAM_API_KEY",
    "SARVAM_ORG_ID",
    "SARVAM_WORKSPACE_ID",
    "SARVAM_APP_ID",
    "SARVAM_APP_VERSION",
    "SARVAM_CONNECTION_ID",
    "SARVAM_AGENT_PHONE_NUMBER",
    "GOOGLE_SERVICE_ACCOUNT_JSON",
    "LEADS_SHEET_ID",
  ].filter((k) => !env(k));
  if (missing.length) return json({ error: `Missing secrets: ${missing.join(", ")}` }, 500);

  const dryRun = env("DIALER_DRY_RUN").toLowerCase() === "true";
  const maxCalls = Number(
    (recallTab ? env("LINK_PENDING_MAX_CALLS_PER_RUN") : "") || env("DIALER_MAX_CALLS_PER_RUN") || "10",
  );
  const startAfter = env("DIALER_START_AFTER") ? Date.parse(env("DIALER_START_AFTER")) : null;
  const followupsEnabled = env("FOLLOWUPS_ENABLED").toLowerCase() === "true";
  // OPENING_LINE_VAR=true: also send opening_line (add it to the agent first, or Sarvam may refuse the call).
  const openingLineVar = env("OPENING_LINE_VAR").toLowerCase() === "true";

  const sheet = new Sheet(await googleToken(), env("LEADS_SHEET_ID"), tabParam ?? (env("LEADS_SHEET_TAB") || "Sheet1"));
  const rows = await sheet.read();
  if (!rows.length) return json({ ok: true, leads: 0 });

  // Columns by header name, so the dialer survives column reordering.
  const header = rows[0].map((h) => (h ?? "").trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const idCol = col("id");
  const nameCol = col("full_name");
  const phoneCol = col("phone_number");
  const platformCol = col("platform");
  const createdCol = col("created_time");
  if (idCol < 0 || phoneCol < 0) return json({ error: "Sheet1 needs 'id' and 'phone_number' headers" }, 500);

  // Add our four columns after the widest row the first time.
  const width = Math.max(...rows.map((r) => r.length));
  let next = width;
  const ourCol: Record<string, number> = {};
  for (const name of OUR_COLS) {
    let i = col(name);
    if (i < 0) {
      i = next++;
      sheet.set(0, i, name);
    }
    ourCol[name] = i;
  }
  // Columns the team writes notes in without a header (e.g. "unanswered Call").
  const noteCols = header
    .map((h, i) => (h === "" && !Object.values(ourCol).includes(i) ? i : -1))
    .filter((i) => i >= 0);

  const cell = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim() : "");
  const rowByLeadId = new Map<string, number>();
  rows.forEach((r, i) => i > 0 && cell(r, idCol) && rowByLeadId.set(cell(r, idCol), i));

  // 1. Copy finished call results from the webhook into the sheet.
  const unsynced = dryRun ? [] : await db.get(
    "parent_calling_sheet_leads?select=id,sheet_lead_id,result_status,outcome_tag&result_synced=eq.false&limit=200",
  );
  const syncedIds: string[] = [];
  for (const u of unsynced) {
    const ri = rowByLeadId.get(u.sheet_lead_id);
    if (ri === undefined) continue;
    const result = [u.result_status, u.outcome_tag].filter(Boolean).join(" · ");
    sheet.set(ri, ourCol[RESULT_COL], result);
    syncedIds.push(u.id);
  }

  // 2. Find new leads and call them.
  const summary: Row[] = [];
  const calledThisRun = new Set<string>(); // phones already rung in this run
  // With only_phone: report every row that mentions that number, and why it was or wasn't called.
  const onlyPhoneDebug: Row[] = [];
  if (onlyPhone) {
    const digits = onlyPhone.slice(3);
    rows.forEach((r, ri) => {
      if (ri === 0 || !r.some((c) => (c ?? "").includes(digits))) return;
      onlyPhoneDebug.push({
        row: ri + 1,
        id: cell(r, idCol),
        phone_cell: cell(r, phoneCol),
        phone_normalized: normalizePhone(cell(r, phoneCol)),
        call_status: cell(r, ourCol[STATUS_COL]),
        columns_with_number: r.map((c, i) => ((c ?? "").includes(digits) ? header[i] || colLetter(i) : null))
          .filter(Boolean),
      });
    });
  }
  let calls = 0;
  for (let ri = 1; ri < rows.length; ri++) {
    const r = rows[ri];
    const leadId = cell(r, idCol);
    const statusCell = cell(r, ourCol[STATUS_COL]);
    // Blank = new lead. "retry" = the team wants this lead called again.
    const retry = statusCell.toLowerCase() === "retry";
    if (!leadId || (statusCell && !retry)) continue;
    if (calls >= maxCalls) break;

    const fullName = cell(r, nameCol);
    const platform = cell(r, platformCol);
    const createdRaw = cell(r, createdCol);
    const created = createdRaw ? Date.parse(createdRaw) : NaN;
    const phone = normalizePhone(cell(r, phoneCol));
    if (onlyPhone && phone !== onlyPhone) continue;

    let status: string;
    if (!phone || cell(r, phoneCol).toLowerCase().includes("test lead")) status = "skipped_invalid";
    else if (!retry && !recallTab && startAfter && Number.isFinite(created) && created < startAfter) {
      status = "skipped_existing";
    } else if (!retry && !recallTab && noteCols.some((i) => cell(r, i))) status = "skipped_manual";
    else status = "calling";

    if (status === "calling") {
      const dnc = await db.get(
        `parent_calling_leads?select=id&phone=eq.${encodeURIComponent(phone!)}&outcome_tag=eq.do_not_call&limit=1`,
      );
      if (dnc.length) status = "skipped_dnc";
      else if (recallTab) {
        // Not twice in a day: leave the row blank and try again on a later run.
        const since = new Date(Date.now() - 86_400_000).toISOString();
        const [recent, queued] = await Promise.all([
          db.get(`parent_calling_calls?select=id&phone=eq.${encodeURIComponent(phone!)}&created_at=gte.${encodeURIComponent(since)}&limit=1`),
          db.get(`parent_calling_followups?select=id&phone=eq.${encodeURIComponent(phone!)}&status=in.(pending,calling)&limit=1`),
        ]);
        if (recent.length || queued.length) {
          summary.push({ row: ri + 1, status: "deferred_recent" });
          continue;
        }
      } else if (!retry) {
        const prior = await db.get(
          `parent_calling_sheet_leads?select=id&phone=eq.${encodeURIComponent(phone!)}&status=eq.called&limit=1`,
        );
        if (prior.length) status = "skipped_duplicate";
      }
    }

    // Dry run: report what would happen, change nothing (only the header cells).
    if (dryRun) {
      summary.push({ row: ri + 1, status: status === "calling" ? "would_call" : status, phone, parentName: firstName(fullName) });
      if (status === "calling") calls++;
      continue;
    }

    // Claim the lead. If another run already has it, the insert returns nothing.
    // A retry re-claims the existing row unless a call is in flight.
    let claimed: Row[] | null = null;
    if (retry) {
      claimed = await db.send(
        `parent_calling_sheet_leads?sheet_lead_id=eq.${encodeURIComponent(leadId)}&status=neq.calling`,
        "PATCH",
        { status, attempt_id: null, error: null, result_status: null, outcome_tag: null, result_synced: true },
        "return=representation",
      );
      if (!claimed?.length) {
        const exists = await db.get(
          `parent_calling_sheet_leads?select=id&sheet_lead_id=eq.${encodeURIComponent(leadId)}`,
        );
        if (exists.length) continue; // a call for this lead is in flight right now
      } else {
        sheet.set(ri, ourCol[RESULT_COL], "");
      }
    }
    if (!claimed?.length) claimed = await db.send(
      "parent_calling_sheet_leads?on_conflict=sheet_lead_id",
      "POST",
      {
        sheet_lead_id: leadId,
        phone,
        full_name: fullName || null,
        platform: platform || null,
        lead_created_at: Number.isFinite(created) ? new Date(created).toISOString() : null,
        status,
      },
      "resolution=ignore-duplicates,return=representation",
    );
    if (!claimed?.length) {
      // Already handled by an earlier run whose sheet write failed: restore the cell.
      const existing = await db.get(
        `parent_calling_sheet_leads?select=status,called_at,attempt_id&sheet_lead_id=eq.${encodeURIComponent(leadId)}`,
      );
      if (existing[0]) {
        sheet.set(ri, ourCol[STATUS_COL], existing[0].status);
        if (existing[0].attempt_id) sheet.set(ri, ourCol[ATTEMPT_COL], existing[0].attempt_id);
      }
      continue;
    }

    if (status !== "calling") {
      sheet.set(ri, ourCol[STATUS_COL], status);
      summary.push({ row: ri + 1, status });
      continue;
    }

    calls++;
    const now = new Date();
    try {
      const parentName = firstName(fullName);
      const agentVars: Row = { parent_name: parentName, child_name: "", lead_source: leadSource(platform) };
      let openingOverride: string | null = null;
      // The memory variables exist in Sarvam only once FOLLOWUPS_ENABLED is switched on.
      if (followupsEnabled) {
        Object.assign(agentVars, { previous_call_summary: "", call_count: "0", followup_reason: "", is_followup: "no" });
        if (openingLineVar) agentVars.opening_line = COLD_GREETING;
        // A parent we spoke to before (link-pending tab): open as a follow-up, with the notes.
        let mem: Row | null = recallTab
          ? (await db.get(
            `parent_calling_memory?select=summary,call_count,last_variables&phone=eq.${encodeURIComponent(phone!)}`,
          ))[0] ?? null
          : null;
        if (recallTab && !mem?.summary) {
          // Calls from before call memory existed: build notes from the lead record.
          const lead = (await db.get(
            `parent_calling_leads?select=child_name,child_class,school_name,pickup_area,main_pain,objection_codes,fee_quoted,outcome_tag,call_summary,connectivity_status&phone=eq.${
              encodeURIComponent(phone!)
            }`,
          ))[0];
          if (lead?.call_summary && lead.connectivity_status === "connected") {
            const facts = [
              ["Child", lead.child_name], ["Class", lead.child_class], ["School", lead.school_name],
              ["Area", lead.pickup_area], ["Main problem", lead.main_pain], ["Objections", lead.objection_codes],
              ["Fee quoted", lead.fee_quoted], ["Outcome", lead.outcome_tag],
            ].filter(([, v]) => v !== null && v !== undefined && String(v).trim()).map(([k, v]) => `- ${k}: ${v}`);
            mem = {
              summary: [...facts, `- Agent summary: ${lead.call_summary}`].join("\n").slice(0, 1400),
              call_count: 1,
              last_variables: { child_name: lead.child_name },
            };
          }
        }
        if (mem?.summary) {
          openingOverride = followupGreeting("link_pending", parentName, mem.summary);
          Object.assign(agentVars, {
            child_name: String(mem.last_variables?.child_name ?? ""),
            previous_call_summary: mem.summary,
            call_count: String(mem.call_count ?? 0),
            followup_reason: "link_pending",
            is_followup: "yes",
          });
          if (openingLineVar && openingOverride) agentVars.opening_line = openingOverride;
        }
      }
      const attemptId = await placeCall(phone!, agentVars, {
        source: "sheet_auto_dialer",
        sheet_lead_id: leadId,
        parent_name: parentName,
        ...(recallTab ? { tab: tabParam } : {}),
      }, openingOverride);
      await db.send(`parent_calling_sheet_leads?sheet_lead_id=eq.${encodeURIComponent(leadId)}`, "PATCH", {
        status: "called",
        attempt_id: attemptId,
        called_at: now.toISOString(),
      });
      sheet.set(ri, ourCol[STATUS_COL], "called");
      sheet.set(ri, ourCol[CALLED_AT_COL], istString(now));
      sheet.set(ri, ourCol[ATTEMPT_COL], attemptId);
      summary.push({ row: ri + 1, status: "called", attemptId });
      calledThisRun.add(phone!);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Call failed", ri + 1, message);
      await db.send(`parent_calling_sheet_leads?sheet_lead_id=eq.${encodeURIComponent(leadId)}`, "PATCH", {
        status: "failed",
        error: message.slice(0, 1000),
        called_at: now.toISOString(),
      });
      sheet.set(ri, ourCol[STATUS_COL], "failed");
      sheet.set(ri, ourCol[CALLED_AT_COL], istString(now));
      sheet.set(ri, ourCol[RESULT_COL], message.slice(0, 200));
      summary.push({ row: ri + 1, status: "failed", error: message });
    }
  }

  // 3. Follow-ups that are due (scheduled by parent-calling-webhook), sharing the same budget.
  const followups: Row[] = [];
  let followupError: string | null = null;
  try {
    const followupWindow = !recallTab && (force || inFollowupWindow());
    if (!followupWindow) {
      followups.push({ status: recallTab ? "followups_run_in_main_dialer" : "outside_followup_window_10:00-20:30" });
    }
    const due = !followupWindow ? [] : await db.get(
      `parent_calling_followups?select=*&status=eq.pending&due_at=lte.${
        encodeURIComponent(new Date().toISOString())
      }${onlyPhone ? `&phone=eq.${encodeURIComponent(onlyPhone)}` : ""}&order=due_at.asc&limit=50`,
    );
    for (const f of due) {
      // Never ring the same parent twice in one run; the follow-up waits for the next run.
      if (calledThisRun.has(f.phone)) {
        followups.push({ id: f.id, phone: f.phone, status: "waiting_called_this_run" });
        continue;
      }
      const dnc = await db.get(
        `parent_calling_leads?select=id&phone=eq.${encodeURIComponent(f.phone)}&outcome_tag=eq.do_not_call&limit=1`,
      );
      if (dnc.length) {
        if (!dryRun) {
          await db.send(`parent_calling_followups?id=eq.${f.id}&status=eq.pending`, "PATCH", {
            status: "cancelled",
            error: "do_not_call",
            updated_at: new Date().toISOString(),
          });
        }
        followups.push({ id: f.id, phone: f.phone, status: "cancelled_dnc" });
        continue;
      }
      if (!followupsEnabled || dryRun) {
        followups.push({
          id: f.id,
          phone: f.phone,
          reason: f.reason,
          attempt_no: f.attempt_no,
          due: istString(new Date(f.due_at)),
          status: followupsEnabled ? "would_followup" : "waiting_followups_disabled",
        });
        continue;
      }
      if (calls >= maxCalls) break;

      // Claim it; another run may have taken it already.
      const claimed = await db.send(
        `parent_calling_followups?id=eq.${f.id}&status=eq.pending`,
        "PATCH",
        { status: "calling", updated_at: new Date().toISOString() },
        "return=representation",
      );
      if (!claimed?.length) continue;

      calls++;
      const mem = (await db.get(
        `parent_calling_memory?select=summary,call_count,full_name,last_variables&phone=eq.${encodeURIComponent(f.phone)}`,
      ))[0] ?? {};
      const parentName = firstName(f.full_name ?? mem.full_name ?? "");
      const opening = followupGreeting(f.reason ?? "", parentName, mem.summary ?? "", (Date.now() - Date.parse(f.due_at)) / 60_000);
      const now = new Date();
      try {
        const attemptId = await placeCall(f.phone, {
          parent_name: parentName,
          child_name: String(mem.last_variables?.child_name ?? ""),
          lead_source: "",
          previous_call_summary: mem.summary ?? "",
          call_count: String(mem.call_count ?? 0),
          followup_reason: f.reason ?? "",
          is_followup: "yes",
          ...(openingLineVar ? { opening_line: opening ?? COLD_GREETING } : {}),
        }, {
          source: "followup_dialer",
          followup_id: f.id,
          sheet_lead_id: f.sheet_lead_id ?? null,
          parent_name: parentName,
        }, opening);
        await db.send(`parent_calling_followups?id=eq.${f.id}`, "PATCH", {
          status: "called",
          attempt_id: attemptId,
          called_at: now.toISOString(),
          updated_at: now.toISOString(),
        });
        followups.push({ id: f.id, phone: f.phone, reason: f.reason, status: "called", attemptId });
        calledThisRun.add(f.phone);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("Follow-up call failed", f.id, message);
        await db.send(`parent_calling_followups?id=eq.${f.id}`, "PATCH", {
          status: "failed",
          error: message.slice(0, 1000),
          called_at: now.toISOString(),
          updated_at: now.toISOString(),
        });
        followups.push({ id: f.id, phone: f.phone, status: "failed", error: message });
      }
    }
  } catch (err) {
    // Never let follow-ups stop the sheet write for the new leads above.
    followupError = err instanceof Error ? err.message : String(err);
    console.error("Follow-ups skipped", followupError);
  }

  await sheet.flush();
  if (syncedIds.length) {
    await db.send(`parent_calling_sheet_leads?id=in.(${syncedIds.join(",")})`, "PATCH", { result_synced: true });
  }

  return json({
    ok: true,
    at: istString(),
    dryRun,
    followupsEnabled,
    calls,
    resultsSynced: syncedIds.length,
    rows: summary,
    ...(onlyPhone ? { only_phone: onlyPhone, headers: { id: idCol, phone_number: phoneCol, call_status: ourCol[STATUS_COL] }, only_phone_rows: onlyPhoneDebug } : {}),
    followups,
    followupError,
  });
}

serve(async (req) => {
  try {
    return await handle(req);
  } catch (err) {
    // Show the reason (e.g. a Google Sheets error) instead of a bare 500.
    const message = err instanceof Error ? err.message : String(err);
    console.error("Dialer run failed", message);
    return json({ error: message.slice(0, 1500) }, 500);
  }
});

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { istStamp, pushCallToTelecrm, pushNoteToTelecrm, telecrmEnabled } from "../_shared/telecrm.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-api-key, x-webhook-secret",
};

type SarvamCampaignWebhook = Record<string, unknown> & {
  attempt_id?: string;
  campaign_id?: string;
  cohort_id?: string;
  app_id?: string;
  app_version?: number;
  user_phone_number?: string;
  user_identifier?: string;
  agent_phone_number?: string | null;
  connectivity_status?: string | null;
  completion_status?: string | null;
  failure_reason?: string | null;
  next_action_status?: string | null;
  duration?: number | null;
  interaction_id?: string | null;
  retry_attempt?: number | null;
  executed_at?: string | null;
  start_datetime?: string | null;
  end_datetime?: string | null;
  initial_agent_variables?: Record<string, unknown> | null;
  final_agent_variables?: Record<string, unknown> | null;
  output_agent_variables?: Record<string, unknown> | null;
  interaction_transcript?: Array<{ role?: string; en_text?: string }> | null;
  // Instant outbound calls (parent-calling-dialer) send status instead of
  // connectivity_status, and no user_phone_number: the dialer puts the phone
  // in webhook_config.metadata.
  status?: string | null;
  webhook_config?: { url?: string; metadata?: Record<string, unknown> | null } | null;
};

const OUTCOMES = new Set([
  "hot_link_sent",
  "warm",
  "callback",
  "human_callback",
  "not_serviceable",
  "cold",
  "invalid",
  "do_not_call",
]);

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (trimmed.startsWith("+")) return trimmed;
  return trimmed;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

function isoOrNull(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function intOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[₹,\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : null;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[₹,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

function yesNoToBool(v: unknown): boolean | null {
  const s = str(v)?.toLowerCase();
  if (!s) return null;
  if (s === "yes" || s === "true" || s === "1") return true;
  if (s === "no" || s === "false" || s === "0") return false;
  return null;
}

function pickAgentVars(payload: SarvamCampaignWebhook): Record<string, unknown> {
  const finalVars = payload.final_agent_variables;
  const outputVars = payload.output_agent_variables;
  const initialVars = payload.initial_agent_variables;
  return {
    ...(initialVars && typeof initialVars === "object" ? initialVars : {}),
    ...(outputVars && typeof outputVars === "object" ? outputVars : {}),
    ...(finalVars && typeof finalVars === "object" ? finalVars : {}),
  };
}

function oneOf(v: unknown, allowed: Set<string>): string | null {
  const s = str(v)?.toLowerCase().replace(/[\s-]+/g, "_") ?? null;
  if (!s) return null;
  return allowed.has(s) ? s : null;
}

function normalizeOutcome(v: unknown): { tag: string | null; claimedPaid: boolean } {
  const raw = str(v)?.toLowerCase().replace(/[—–-]/g, " ").replace(/\s+/g, " ").trim() ?? "";
  if (!raw) return { tag: null, claimedPaid: false };
  const compact = raw.replace(/\s+/g, "_");
  if (compact === "converted" || raw === "converted") {
    return { tag: "hot_link_sent", claimedPaid: true };
  }
  const aliases: Record<string, string> = {
    hot: "hot_link_sent",
    hot_link_sent: "hot_link_sent",
    "hot link sent": "hot_link_sent",
    warm: "warm",
    callback: "callback",
    human_callback: "human_callback",
    "human callback": "human_callback",
    not_serviceable: "not_serviceable",
    "not serviceable": "not_serviceable",
    cold: "cold",
    invalid: "invalid",
    do_not_call: "do_not_call",
    "do not call": "do_not_call",
    dnc: "do_not_call",
  };
  const tag = aliases[compact] ?? aliases[raw] ?? null;
  return { tag: tag && OUTCOMES.has(tag) ? tag : null, claimedPaid: false };
}

function normalizeDirection(v: unknown): string | null {
  const s = str(v)?.toLowerCase() ?? "";
  if (!s) return null;
  if (s === "both" || s.includes("dono") || s.includes("two")) return "both";
  if (s === "one_way" || s === "one-way" || s === "one way" || s.includes("ek taraf")) {
    return "one_way";
  }
  return null;
}

function whatsappRecipient(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  return null;
}

type WhatsAppSend =
  | { sent: true; to: string; messageId: string; template: string }
  | { sent: false; reason: string };

function templateNotReady(reason: string): boolean {
  const text = reason.toLowerCase();
  return text.includes("template") &&
    (text.includes("not exist") || text.includes("not approved") ||
      text.includes("pending") || text.includes("paused") ||
      text.includes("disabled"));
}

async function sendTemplate(
  to: string,
  name: string,
  buttonParam: string | null,
): Promise<WhatsAppSend> {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneNumberId) {
    return { sent: false, reason: "whatsapp_not_configured" };
  }
  const template: Record<string, unknown> = {
    name,
    language: { code: "en_US" },
  };
  if (buttonParam) {
    template.components = [
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: buttonParam }],
      },
    ];
  }
  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "template",
          template,
        }),
      },
    );
    const body = await res.json().catch(() => ({})) as {
      error?: { message?: string };
      messages?: Array<{ id?: string }>;
    };
    if (!res.ok) {
      console.error("WhatsApp send failed", name, res.status, body);
      return { sent: false, reason: body.error?.message ?? `HTTP ${res.status}` };
    }
    return {
      sent: true,
      to,
      template: name,
      messageId: String(body.messages?.[0]?.id ?? ""),
    };
  } catch (err) {
    console.error("WhatsApp send error", name, err);
    return { sent: false, reason: "whatsapp_request_failed" };
  }
}

// The body text of an approved template, for the TeleCRM log (cached per instance).
const templateTexts = new Map<string, string>();
async function templateText(name: string): Promise<string | null> {
  if (templateTexts.has(name)) return templateTexts.get(name)!;
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const waba = Deno.env.get("WHATSAPP_WABA_ID") || "1420297062514384";
  if (!token) return null;
  try {
    const r = await fetch(
      `https://graph.facebook.com/v21.0/${waba}/message_templates?name=${encodeURIComponent(name)}&fields=name,components`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) },
    );
    const b = await r.json();
    const comps = (b.data ?? []).find((t: any) => t.name === name)?.components ?? [];
    const text = comps
      .map((c: any) =>
        c.type === "BUTTONS"
          ? (c.buttons ?? []).map((x: any) => `[${x.text}${x.url ? ` → ${x.url}` : ""}]`).join(" ")
          : c.text ?? ""
      )
      .filter(Boolean)
      .join("\n");
    if (text) templateTexts.set(name, text);
    return text || null;
  } catch {
    return null;
  }
}

async function sendPaymentLink(to: string): Promise<WhatsAppSend> {
  // Static Razorpay button. No suffix. Falls back while Meta review is pending.
  const direct = await sendTemplate(to, "payment_link_direct", null);
  if (direct.sent || !templateNotReady(direct.reason)) return direct;
  const button = Deno.env.get("WHATSAPP_TEMPLATE_BUTTON_PARAM") || "click";
  return sendTemplate(to, "payment_link", button);
}

async function forwardToSheet(payload: SarvamCampaignWebhook) {
  const url = Deno.env.get("PARENT_CALLING_SHEETS_WEBHOOK_URL");
  if (!url) return { forwarded: false };
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
    });
    const ok = res.status >= 200 && res.status < 400;
    if (!ok) {
      console.error("Sheet forward failed", res.status);
    }
    return { forwarded: ok, status: res.status };
  } catch (err) {
    console.error("Sheet forward error", err);
    return { forwarded: false };
  }
}

// ---------- follow-ups and call memory ----------
// Every instant-outbound call (from parent-calling-dialer) updates
// parent_calling_memory for the phone and may schedule one row in
// parent_calling_followups. The dialer places due follow-ups only when its
// FOLLOWUPS_ENABLED secret is "true".

const IST_MIN = 330;
const MAX_ATTEMPTS = 3; // the first call plus two retries

// PERSISTENT_FOLLOWUPS=true: keep calling every FOLLOWUP_RETRY_MINUTES (default 60, within
// 10:00–20:30 IST) after every call that did not end with the link sent (hot / warm), until
// the parent gets the link, asks not to be called (do-not-call), or the number is invalid or
// not serviceable. A callback the parent asks for keeps its time. FOLLOWUP_MAX_ATTEMPTS caps
// the calls per parent (0 or unset = no cap).
const persistentFollowups = () => (Deno.env.get("PERSISTENT_FOLLOWUPS") ?? "").trim().toLowerCase() === "true";
const retryMinutes = () => Math.max(15, Number(Deno.env.get("FOLLOWUP_RETRY_MINUTES") || "60") || 60);
const maxAttempts = () => Number(Deno.env.get("FOLLOWUP_MAX_ATTEMPTS") || "0") || 0;
const STOP_TAGS = new Set(["hot_link_sent", "warm", "do_not_call", "invalid", "not_serviceable"]);
const WINDOW_START = 10 * 60; // 10:00 IST
const WINDOW_END = 20 * 60 + 30; // 20:30 IST
const SUMMARY_MAX = 1500;

type IstDay = { y: number; m: number; d: number };

function istDay(d: Date, plusDays = 0): IstDay {
  const ist = new Date(d.getTime() + IST_MIN * 60_000 + plusDays * 86_400_000);
  return { y: ist.getUTCFullYear(), m: ist.getUTCMonth(), d: ist.getUTCDate() };
}

function istMinutes(d: Date): number {
  const ist = new Date(d.getTime() + IST_MIN * 60_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

function atIst(day: IstDay, hour: number, minute = 0): Date {
  return new Date(Date.UTC(day.y, day.m, day.d, hour, minute) - IST_MIN * 60_000);
}

function istLabel(d: Date): string {
  return new Date(d.getTime() + IST_MIN * 60_000).toISOString().replace("T", " ").slice(0, 16) + " IST";
}

// Move a time forward into 10:00–20:30 IST, and at least 5 minutes from now.
function clampToWindow(t: Date, now = new Date()): Date {
  let d = t.getTime() < now.getTime() + 5 * 60_000 ? new Date(now.getTime() + 5 * 60_000) : t;
  const mins = istMinutes(d);
  if (mins < WINDOW_START) d = atIst(istDay(d), 10);
  else if (mins > WINDOW_END) d = atIst(istDay(d, 1), 10);
  return d;
}

function nextDayEvening(now: Date): Date {
  return atIst(istDay(now, 1), 18, 30);
}

// Free-text callback time from Aakash ("tomorrow 6pm", "kal shaam 7 baje",
// "2025-12-11T18:00", "in 2 hours") → a Date, or null if it can't be read.
function parseCallbackTime(raw: string, now = new Date()): Date | null {
  const text = raw.trim();
  if (!text) return null;

  if (/^\d{4}-\d{2}-\d{2}/.test(text)) {
    const hasZone = /(z|[+-]\d{2}:?\d{2})$/i.test(text);
    const t = Date.parse(hasZone ? text : text.replace(" ", "T") + "+05:30");
    if (Number.isFinite(t)) return new Date(t);
  }

  const words: Record<string, string> = {
    one: "1", ek: "1", two: "2", do: "2", three: "3", teen: "3", four: "4", char: "4", chaar: "4",
    five: "5", paanch: "5", panch: "5", ten: "10", das: "10", fifteen: "15", pandrah: "15",
    twenty: "20", bees: "20", thirty: "30", tees: "30", half: "0.5", aadha: "0.5", adha: "0.5",
  };
  const s = text.toLowerCase().replace(
    /\b(one|ek|two|do|three|teen|four|chaar|char|five|paanch|panch|ten|das|fifteen|pandrah|twenty|bees|thirty|tees|half|aadha|adha)\b(?=\s*(an?\s+)?(hours?|hrs?|ghante?|ghanta|minutes?|mins?|minat))/g,
    (w) => words[w] ?? w,
  ).replace(/\b(?:in\s+)an\s+hour\b/, "in 1 hour");

  const rel = s.match(/(?:in\s+)?(\d{1,3}(?:\.5)?|0\.5)\s*(?:an?\s+)?(hours?|hrs?|ghante?|ghanta|minutes?|mins?|minat)\b/);
  if (rel && !/(am|pm|baje|bje)\b/.test(s)) {
    const n = Number(rel[1]);
    const minutes = /^(m)/.test(rel[2]) ? n : n * 60;
    return new Date(now.getTime() + minutes * 60_000);
  }

  let dayOffset: number | null = null;
  if (/day after tomorrow|parso|parson/.test(s)) dayOffset = 2;
  else if (/tomorrow|tmrw|\bkal\b|kal\s/.test(s)) dayOffset = 1;
  else if (/today|\baaj\b|tonight/.test(s)) dayOffset = 0;

  const morning = /morning|subah|(?:^|[\d\s])am\b|a\.m\./.test(s);
  const afternoon = /afternoon|dopahar|dopeher/.test(s);
  const evening = /evening|shaam|sham\b|night|raat|tonight|(?:^|[\d\s])pm\b|p\.m\./.test(s);

  let hour: number | null = null;
  let minute = 0;
  const tm = s.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.|baje|bje|o'?clock)?/);
  if (tm) {
    const h = Number(tm[1]);
    if (h >= 0 && h <= 23) {
      hour = h;
      minute = tm[2] ? Math.min(59, Number(tm[2])) : 0;
      if (!tm[2] && /saa?dhe|saade|sadhe|half past/.test(s)) minute = 30; // "saadhe 6" = 6:30
    }
  }
  if (hour !== null && hour <= 12) {
    if (hour === 12) hour = morning && !evening ? 0 : 12;
    else if (evening || afternoon) hour += 12;
    else if (!morning) hour = hour <= 8 ? hour + 12 : hour; // "6 baje" → 18:00; "10 baje" → 10:00
  }
  if (hour === null) {
    if (morning) {
      hour = 10;
      minute = 30;
    } else if (afternoon) hour = 14;
    else if (evening) {
      hour = 18;
      minute = 30;
    }
  }

  if (hour === null && dayOffset === null) return null;
  if (hour === null) {
    hour = 18;
    minute = 30;
  }
  let when = atIst(istDay(now, dayOffset ?? 0), hour, minute);
  if (dayOffset === null && when.getTime() <= now.getTime() + 10 * 60_000) {
    when = atIst(istDay(now, 1), hour, minute);
  }
  return when;
}

// When to call again after a payment-reminder call: the date the parent named ("after the
// 25th", "20 tarikh", "in 3 days", "next week"), else the time parseCallbackTime reads,
// else the next day. Dates start at 10:00 IST.
function reminderCallbackDate(raw: string | null, now = new Date()): Date {
  const s = (raw ?? "").toLowerCase();
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const mon = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
  const a = s.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s*(?:of\\s+)?${mon}\\b`));
  const b = s.match(new RegExp(`\\b${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`));
  const c = s.match(/\b(\d{1,2})(?:st|nd|rd|th|\s*(?:tarikh|tareekh))\b/);
  const d = s.match(/\b(1[3-9]|2\d|3[01])\s+ke\s+baad\b|\bafter\s+(1[3-9]|2\d|3[01])$/); // "25 ke baad"
  const dom = Number(a?.[1] ?? b?.[2] ?? c?.[1] ?? d?.[1] ?? d?.[2] ?? 0);
  if (dom >= 1 && dom <= 31) {
    const named = a?.[2] ?? b?.[1];
    const t = istDay(now);
    const after = /\bafter\b|\bbaad\b/.test(s) ? 1 : 0;
    let m = named ? months.indexOf(named) : t.m;
    let y = t.y;
    if (!named && dom < t.d) m += 1;
    if (named && (m < t.m || (m === t.m && dom < t.d))) y += 1;
    return new Date(Date.UTC(y, m, dom + after, 10) - IST_MIN * 60_000);
  }
  const nums: Record<string, number> = { a: 1, an: 1, one: 1, ek: 1, two: 2, do: 2, three: 3, teen: 3, four: 4, char: 4, five: 5, paanch: 5 };
  const span = s.match(/\b(\d{1,2}|an?|one|ek|two|do|three|teen|four|char|five|paanch)\s*(days?|din|weeks?|week's|hafte|hafta|months?|mahine|mahina)\b/);
  const unit = span?.[2] ?? (/next week|agle haf/.test(s) ? "week" : /next month|agle mahine/.test(s) ? "month" : null);
  if (unit) {
    const n = span ? nums[span[1]] ?? Number(span[1]) : 1;
    const days = n * (/^(week|haf)/.test(unit) ? 7 : /^(month|mahin)/.test(unit) ? 30 : 1);
    return atIst(istDay(now, Math.max(1, days)), 10);
  }
  const parsed = s ? parseCallbackTime(s, now) : null;
  return parsed ? clampToWindow(parsed, now) : atIst(istDay(now, 1), 10);
}

function transcriptText(t: SarvamCampaignWebhook["interaction_transcript"], lastTurns = 40): string {
  if (!Array.isArray(t)) return "";
  return t
    .slice(-lastTurns)
    // Drop agent lines that are only a bracketed note, e.g. "(The opening line has already been
    // played …)": they are not speech, and copied into call notes they teach the agent to say them.
    .map((m) => `${m.role === "user" ? "Parent" : "Aakash"}: ${String(m.en_text ?? "").trim()}`)
    .filter((l) => !/^Aakash: [(\[][^)\]]*[)\]]?\.?$/.test(l))
    .filter((l) => !l.endsWith(":"))
    .join("\n");
}

async function summarizeCall(
  transcript: string,
  vars: Record<string, unknown>,
): Promise<{ text: string; source: "sarvam" | "transcript"; error?: string }> {
  // Without the chat API: the facts Aakash recorded, then the last lines of the call.
  const fallback = (error: string) => {
    const labels: Record<string, string> = {
      child_name: "Child", child_class: "Class", school_name: "School", pickup_area: "Area",
      direction: "Direction", current_mode: "Travels by", main_pain: "Main problem",
      fee_quoted: "Fee quoted", objection_codes: "Objections", link_agreed: "Agreed to WhatsApp link",
      outcome_tag: "Outcome", callback_time: "Asked to call back", call_summary: "Agent summary",
    };
    const facts = Object.entries(labels)
      .map(([k, label]) => (str(vars[k]) ? `- ${label}: ${str(vars[k])}` : null))
      .filter(Boolean)
      .join("\n");
    // Only the parent's own words: notes that quote Aakash's lines make the next call repeat them.
    const lines = transcript.split("\n").filter((l) => l.startsWith("Parent:")).slice(-6).join("\n").slice(0, 700);
    const text = [facts, lines ? `What the parent said last:\n${lines}` : ""].filter(Boolean).join("\n");
    return { text: text.slice(0, 1400), source: "transcript" as const, error };
  };
  // The chat API takes a key from dashboard.sarvam.ai, not the Agents (apps.sarvam.ai) key.
  const key = Deno.env.get("SARVAM_LLM_API_KEY") || Deno.env.get("SARVAM_API_KEY");
  if (!key) return fallback("no SARVAM_LLM_API_KEY");

  const known = Object.fromEntries(
    Object.entries(vars).filter(([k, v]) =>
      v !== null && v !== "" && !["previous_call_summary"].includes(k)
    ),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch("https://api.sarvam.ai/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: { "api-subscription-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: Deno.env.get("SARVAM_SUMMARY_MODEL") || "sarvam-105b",
        max_tokens: 600,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content:
              "You write call notes for a school cab sales agent who will call this parent again. " +
              "Reply with 3 or 4 short English bullet lines starting with '- ', nothing else. Cover: " +
              "child, school and area details; how interested the parent is; objections; what was promised; " +
              "any callback time asked for. Do not invent facts.",
          },
          {
            role: "user",
            content: `Agent variables: ${JSON.stringify(known).slice(0, 1500)}\n\nTranscript:\n${transcript.slice(-6000)}`,
          },
        ],
      }),
    });
    const body = await res.json().catch(() => ({})) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: unknown;
    };
    if (!res.ok) {
      const detail = `HTTP ${res.status} ${JSON.stringify(body).slice(0, 400)}`;
      console.error("Sarvam summary failed", detail);
      return fallback(detail);
    }
    const content = String(body.choices?.[0]?.message?.content ?? "")
      .replace(/<think>[\s\S]*?<\/think>/g, "")
      .trim();
    if (!content) return fallback(`empty reply ${JSON.stringify(body).slice(0, 300)}`);
    return { text: content.slice(0, 700), source: "sarvam" };
  } catch (err) {
    console.error("Sarvam summary error", err);
    return fallback(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

// Newest call first; drop the oldest notes once over SUMMARY_MAX.
function mergeSummary(previous: string | null, entry: string): string {
  const merged = previous ? `${entry}\n\n${previous}` : entry;
  if (merged.length <= SUMMARY_MAX) return merged;
  const blocks = merged.split("\n\n");
  let out = "";
  for (const b of blocks) {
    if ((out ? out.length + 2 : 0) + b.length > SUMMARY_MAX) break;
    out = out ? `${out}\n\n${b}` : b;
  }
  return out || merged.slice(0, SUMMARY_MAX);
}

type FollowupResult = Record<string, unknown>;

// deno-lint-ignore no-explicit-any
async function handleFollowups(supabase: any, args: {
  payload: SarvamCampaignWebhook;
  meta: Record<string, unknown>;
  phone: string;
  parentName: string | null;
  vars: Record<string, unknown>;
  status: string | null;
  outcomeTag: string | null;
  optedOut: boolean;
}): Promise<FollowupResult> {
  const { payload, meta, phone, parentName, vars, outcomeTag, optedOut } = args;
  const status = (args.status ?? "").toLowerCase();
  const now = new Date();
  const out: FollowupResult = {};
  const attemptId = str(payload.attempt_id);
  const followupId = str(meta.followup_id);
  const sheetLeadId = str(meta.sheet_lead_id);

  // 1. The follow-up row this call came from, if any.
  // deno-lint-ignore no-explicit-any
  let source: any = null;
  if (followupId) {
    const { data, error } = await supabase
      .from("parent_calling_followups")
      .update({ status: "called", result_status: status || null, updated_at: now.toISOString() })
      .eq("id", followupId)
      .select("id, reason, attempt_no, sheet_lead_id, full_name")
      .maybeSingle();
    if (error) console.error("Follow-up result update failed", error);
    source = data;
  }

  // 2. Memory.
  const { data: prev } = await supabase
    .from("parent_calling_memory")
    .select("summary, call_count, full_name")
    .eq("phone", phone)
    .maybeSingle();
  const callCount = (prev?.call_count ?? 0) + 1;
  let summary: string | null = prev?.summary ?? null;
  const callbackText = str(vars.callback_time);
  const transcript = transcriptText(payload.interaction_transcript);
  // Only conversations go into the notes: a call where the parent never spoke adds nothing.
  if (status === "connected" && (!transcript || transcript.includes("Parent:"))) {
    const dateLabel = istLabel(now).slice(5, 10).split("-").reverse().join("/");
    const notes = transcript
      ? await summarizeCall(transcript, vars)
      : { text: str(vars.call_summary) ?? "- Connected, no transcript.", source: "transcript" as const };
    out.summary_source = notes.source;
    if ("error" in notes && notes.error) out.summary_error = notes.error;
    summary = mergeSummary(summary, `Call ${callCount} (${dateLabel}):\n${notes.text}`);
  }
  const finalVars = payload.final_agent_variables && typeof payload.final_agent_variables === "object"
    ? payload.final_agent_variables
    : null;
  const memRow = {
    phone,
    full_name: parentName ?? prev?.full_name ?? str(meta.parent_name),
    last_call_at: now.toISOString(),
    last_status: status || null,
    call_count: callCount,
    summary,
    last_variables: finalVars ?? (Object.keys(vars).length ? vars : null),
    callback_time_text: callbackText,
    updated_at: now.toISOString(),
  };
  const mem = await supabase.from("parent_calling_memory").upsert(memRow, { onConflict: "phone" });
  if (mem.error) console.error("Memory upsert failed", mem.error);
  out.memory = { call_count: callCount, summary_chars: summary?.length ?? 0 };

  // Payment-reminder calls keep the memory but never schedule follow-ups: the daily
  // payment-reminder run calls again tomorrow if the lead is still not paid.
  if (str(meta.call_purpose) === "payment_reminder") {
    out.scheduled = null;
    out.skipped = "payment_reminder";
    return out;
  }

  // 3. Schedule the next follow-up.
  const pendingQuery = () =>
    supabase.from("parent_calling_followups").select("id, reason").eq("phone", phone).eq("status", "pending");

  const dncLead = await supabase
    .from("parent_calling_leads")
    .select("id")
    .eq("phone", phone)
    .eq("outcome_tag", "do_not_call")
    .limit(1);
  if (optedOut || (dncLead.data?.length ?? 0) > 0) {
    await supabase
      .from("parent_calling_followups")
      .update({ status: "cancelled", error: "do_not_call", updated_at: now.toISOString() })
      .eq("phone", phone)
      .eq("status", "pending");
    out.scheduled = null;
    out.skipped = "do_not_call";
    return out;
  }

  // Retries count from the call that started the chain (a lead call or a callback).
  const chainAttempt = source && (source.reason === "no_answer" || source.reason === "busy")
    ? Number(source.attempt_no) || 1
    : 1;

  let reason: string | null = null;
  let dueAt: Date | null = null;
  let parsedCallback: Date | null = null;
  const persistent = persistentFollowups();
  let persistentCalls = 0;
  if (persistent) {
    // Stop once the link is sent (hot / warm, or the lead is no longer open) or the
    // number is not one to call again.
    const lead = await supabase
      .from("parent_calling_leads")
      .select("follow_up_status, lead_status")
      .eq("phone", phone)
      .limit(1)
      .maybeSingle();
    const linkSent = lead.data && lead.data.follow_up_status && lead.data.follow_up_status !== "open";
    const stopTag = outcomeTag && STOP_TAGS.has(outcomeTag) ? outcomeTag : null;
    const stop = stopTag ?? (linkSent ? `lead_${lead.data.follow_up_status}` : null) ??
      (lead.data?.lead_status === "do_not_call" ? "do_not_call" : null);
    // Chain length: every follow-up call of this parent so far.
    const { count } = await supabase
      .from("parent_calling_followups")
      .select("id", { count: "exact", head: true })
      .eq("phone", phone)
      .eq("status", "called");
    const calls = (count ?? 0) + 1;
    persistentCalls = calls;
    const cap = maxAttempts();
    if (stop) {
      await supabase
        .from("parent_calling_followups")
        .update({ status: "cancelled", error: `stopped_${stop}`, updated_at: now.toISOString() })
        .eq("phone", phone)
        .eq("status", "pending");
      out.scheduled = null;
      out.skipped = `stopped_${stop}`;
      return out;
    }
    if (cap && calls >= cap) {
      out.scheduled = null;
      out.skipped = `max_attempts_${cap}`;
      return out;
    }
    if (status === "connected" && callbackText) {
      reason = "callback_requested";
      parsedCallback = parseCallbackTime(callbackText, now);
      // A time we can't read ("next week", "after exams"): next evening, not in 2 hours.
      dueAt = parsedCallback ?? nextDayEvening(now);
      out.callback_parsed = parsedCallback ? istLabel(parsedCallback) : "unparsed → next day 18:30";
    } else if (status === "no_answer" || status === "busy" || status === "connected") {
      reason = status === "connected" ? "interested_nudge" : status;
      dueAt = new Date(now.getTime() + retryMinutes() * 60_000);
    }
  } else if (status === "no_answer" || status === "busy") {
    if (chainAttempt < MAX_ATTEMPTS) {
      reason = status;
      if (status === "busy") dueAt = new Date(now.getTime() + 30 * 60_000);
      else dueAt = chainAttempt === 1 ? new Date(now.getTime() + 2 * 3_600_000) : nextDayEvening(now);
    } else out.skipped = `max_attempts_${MAX_ATTEMPTS}`;
  } else if (status === "connected") {
    if (callbackText) {
      reason = "callback_requested";
      parsedCallback = parseCallbackTime(callbackText, now);
      dueAt = parsedCallback ?? nextDayEvening(now);
      out.callback_parsed = parsedCallback ? istLabel(parsedCallback) : "unparsed → next day 18:30";
    } else if (outcomeTag === "warm" || outcomeTag === "callback") {
      const nudged = await supabase
        .from("parent_calling_followups")
        .select("id")
        .eq("phone", phone)
        .eq("reason", "interested_nudge")
        .limit(1);
      if ((nudged.data?.length ?? 0) === 0) {
        reason = "interested_nudge";
        dueAt = nextDayEvening(now);
      } else out.skipped = "already_nudged";
    }
  }
  if (!reason || !dueAt) {
    out.scheduled = null;
    return out;
  }

  const { data: pending } = await pendingQuery();
  if ((pending?.length ?? 0) > 0) {
    if (status === "connected") {
      // A fresh conversation replaces older retries or nudges.
      await supabase
        .from("parent_calling_followups")
        .update({ status: "cancelled", error: "superseded", updated_at: now.toISOString() })
        .eq("phone", phone)
        .eq("status", "pending");
    } else {
      out.scheduled = null;
      out.skipped = "pending_exists";
      return out;
    }
  }

  // FOLLOWUP_TEST_PHONES (comma-separated, e.g. "+9198xxxxxxxx"): for these numbers
  // retries come 2 minutes later and callbacks keep their exact time (at least 1
  // minute away), with no 10:00–20:30 window, so the flow can be tried any time.
  const testPhones = (Deno.env.get("FOLLOWUP_TEST_PHONES") ?? "")
    .split(",")
    .map((p) => normalizePhone(p))
    .filter(Boolean);
  const testing = testPhones.includes(phone);
  if (testing && reason !== "callback_requested") dueAt = new Date(now.getTime() + 2 * 60_000);
  const due = testing ? new Date(Math.max(dueAt.getTime(), now.getTime() + 60_000)) : clampToWindow(dueAt, now);
  if (testing) out.test_phone = true;
  const row = {
    phone,
    sheet_lead_id: sheetLeadId ?? source?.sheet_lead_id ?? null,
    full_name: parentName ?? source?.full_name ?? str(meta.parent_name),
    reason,
    attempt_no: persistent ? persistentCalls + 1 : reason === "no_answer" || reason === "busy" ? chainAttempt + 1 : 1,
    due_at: due.toISOString(),
    source_attempt_id: attemptId,
  };
  const ins = await supabase.from("parent_calling_followups").insert(row).select("id, due_at").single();
  if (ins.error) {
    console.error("Follow-up insert failed", ins.error);
    out.scheduled = null;
    out.error = ins.error.message;
  } else {
    out.scheduled = { id: ins.data.id, reason, attempt_no: row.attempt_no, due_ist: istLabel(due) };
  }
  return out;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  }

  // Sarvam's campaign wizard only has a URL field. It does not send a custom header.

  let payload: SarvamCampaignWebhook;
  try {
    payload = JSON.parse(await req.text());
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const meta = payload.webhook_config?.metadata ?? {};
  // Daily payment-reminder call (parent-calling-dialer {"mode":"payment_reminder"}).
  const paymentReminder = str(meta.call_purpose) === "payment_reminder" ||
    str(meta.source) === "payment_reminder_dialer";
  // metadata.test === true for the fake number +919999999999 only: a hand-made
  // test payload. Saved like a real call, but never forwarded to the Google
  // Sheet or sent a WhatsApp message; the response includes the saved memory
  // and follow-ups. metadata.cleanup === true deletes every row for that number.
  const TEST_PHONE = "+919999999999";
  const isTest = meta.test === true && str(meta.user_phone_number) === TEST_PHONE;
  const phoneRaw = str(payload.user_phone_number) ?? str(meta.user_phone_number);
  const connectivityStatus = str(payload.connectivity_status) ?? str(payload.status);
  const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
  const vars = pickAgentVars(payload);

  const parentName =
    str(vars.parent_name) ??
    str(vars.user_name) ??
    str(vars.customer_name) ??
    str(meta.parent_name);
  const childName = str(vars.child_name);
  const outcome = normalizeOutcome(vars.outcome_tag);
  const durationSec = numOrNull(payload.duration);
  const talkedWarm = durationSec !== null && durationSec > 150;
  const optedOut = outcome.tag === "do_not_call" || outcome.tag === "invalid";
  const outcomeTag =
    talkedWarm && outcome.tag !== "hot_link_sent" && !optedOut
      ? "warm"
      : outcome.tag;
  const needsHuman =
    yesNoToBool(vars.needs_human) ??
    yesNoToBool(vars.needs_human_escalation) ??
    outcome.claimedPaid;

  const direction = normalizeDirection(vars.direction);
  const currentMode = oneOf(
    vars.current_mode,
    new Set(["bus", "van", "self", "new", "other"]),
  );
  const mainPain = oneOf(
    vars.main_pain,
    new Set(["time", "waiting", "safety", "routine", "price"]),
  );
  const routeStatus = oneOf(
    vars.route_status,
    new Set(["unknown", "seats", "full", "not_covered"]),
  );

  const callRow = {
    attempt_id: str(payload.attempt_id),
    campaign_id: str(payload.campaign_id),
    cohort_id: str(payload.cohort_id),
    app_id: str(payload.app_id),
    app_version: intOrNull(payload.app_version),
    phone,
    user_identifier: str(payload.user_identifier),
    parent_name: parentName,
    child_name: childName,
    agent_phone_number: str(payload.agent_phone_number),
    connectivity_status: connectivityStatus,
    completion_status: str(payload.completion_status),
    failure_reason: str(payload.failure_reason),
    next_action_status: str(payload.next_action_status),
    duration_sec: durationSec,
    interaction_id: str(payload.interaction_id),
    retry_attempt: intOrNull(payload.retry_attempt),
    executed_at: isoOrNull(payload.executed_at),
    started_at: isoOrNull(payload.start_datetime),
    ended_at: isoOrNull(payload.end_datetime),
    whatsapp_number: str(vars.whatsapp_number),
    child_class: str(vars.child_class),
    child_count: intOrNull(vars.child_count),
    school_name: str(vars.school_name),
    pickup_area: str(vars.pickup_area),
    direction: str(vars.direction),
    current_mode: str(vars.current_mode),
    main_pain: str(vars.main_pain),
    route_status: str(vars.route_status),
    distance_km: numOrNull(vars.distance_km),
    fee_quoted: numOrNull(vars.fee_quoted),
    prebook_explained: str(vars.prebook_explained),
    link_agreed: str(vars.link_agreed),
    objection_codes: str(vars.objection_codes),
    unanswered_questions: str(vars.unanswered_questions),
    callback_time: str(vars.callback_time),
    lead_score: intOrNull(vars.lead_score),
    outcome_tag: outcomeTag ?? str(vars.outcome_tag),
    needs_human: needsHuman === null ? str(vars.needs_human) : needsHuman ? "yes" : "no",
    call_summary: str(vars.call_summary),
    agent_variables: vars,
    transcript: payload.interaction_transcript ?? null,
    raw_payload: payload,
  };

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceKey) {
    console.error("Missing Supabase env");
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  if (isTest && meta.cleanup === true) {
    const deleted: Record<string, unknown> = {};
    for (const table of ["parent_calling_followups", "parent_calling_memory", "parent_calling_calls", "parent_calling_leads"]) {
      const { data, error } = await supabase.from(table).delete().eq("phone", TEST_PHONE).select("phone");
      deleted[table] = error ? error.message : data?.length ?? 0;
    }
    return jsonResponse({ ok: true, cleanup: deleted });
  }

  // A report Sarvam sends twice for the same call is not pushed to TeleCRM twice.
  // Also used so a repeated report does not resend the payment link.
  const seenBefore = callRow.attempt_id
    ? ((await supabase.from("parent_calling_calls").select("id").eq("attempt_id", callRow.attempt_id).limit(1)).data
      ?.length ?? 0) > 0
    : false;
  const callWrite = callRow.attempt_id
    ? await supabase
      .from("parent_calling_calls")
      .upsert(callRow, { onConflict: "attempt_id" })
      .select("id, attempt_id, phone")
      .single()
    : await supabase
      .from("parent_calling_calls")
      .insert(callRow)
      .select("id, attempt_id, phone")
      .single();

  if (callWrite.error) {
    console.error("Call insert failed", callWrite.error);
    return jsonResponse({ ok: false, error: callWrite.error.message }, 500);
  }

  let lead: {
    id: string;
    phone: string;
    outcome_tag: string | null;
    follow_up_status: string;
  } | null = null;
  if (phone) {
    // lead_status stays team-owned. follow_up_status is updated only after a
    // hot or warm WhatsApp send, and only while it is still open.
    const leadRow = {
      phone,
      parent_name: parentName,
      child_name: childName,
      whatsapp_number: str(vars.whatsapp_number),
      child_class: str(vars.child_class),
      child_count: intOrNull(vars.child_count),
      school_name: str(vars.school_name),
      pickup_area: str(vars.pickup_area),
      direction,
      current_mode: currentMode,
      main_pain: mainPain,
      route_status: routeStatus,
      distance_km: numOrNull(vars.distance_km),
      fee_quoted: numOrNull(vars.fee_quoted),
      prebook_explained: yesNoToBool(vars.prebook_explained),
      link_agreed: yesNoToBool(vars.link_agreed),
      objection_codes: str(vars.objection_codes),
      unanswered_questions: str(vars.unanswered_questions),
      callback_time: str(vars.callback_time),
      lead_score: intOrNull(vars.lead_score),
      outcome_tag: outcomeTag,
      needs_human: needsHuman ?? false,
      sarvam_attempt_id: str(payload.attempt_id),
      sarvam_campaign_id: str(payload.campaign_id),
      sarvam_interaction_id: str(payload.interaction_id),
      connectivity_status: connectivityStatus,
      call_duration_sec: durationSec,
      call_summary: str(vars.call_summary),
      transcript: payload.interaction_transcript ?? null,
      last_called_at: isoOrNull(payload.executed_at) ?? new Date().toISOString(),
    };

    // A payment-reminder call only adds what it learned: it never clears facts from
    // earlier calls, and keeps the hot tag unless the parent asks not to be called.
    // ("invalid" on a reminder call is almost always a parent who hung up after the
    // first line; the number is known to be good, so the lead stays in the queue.)
    const writeRow: Record<string, unknown> = paymentReminder
      ? Object.fromEntries(Object.entries(leadRow).filter(([k, v]) =>
        v !== null && v !== undefined && k !== "needs_human" &&
        (k !== "outcome_tag" || v === "do_not_call")
      ))
      // A call with no outcome (busy, no answer) says nothing new about the lead, so it
      // must not clear an earlier tag such as hot_link_sent or do_not_call.
      : Object.fromEntries(Object.entries(leadRow).filter(([k, v]) => k !== "outcome_tag" || v !== null && v !== undefined));
    const { data, error } = await supabase
      .from("parent_calling_leads")
      .upsert(writeRow, { onConflict: "phone" })
      .select("id, phone, outcome_tag, follow_up_status")
      .single();

    if (error) {
      console.error("Lead upsert failed", error);
    } else {
      lead = data;
    }
  }

  let whatsapp: WhatsAppSend | null = null;
  const hotLead =
    outcome.tag === "hot_link_sent" &&
    !outcome.claimedPaid &&
    yesNoToBool(vars.link_agreed) !== false;
  const warmLead = talkedWarm && !optedOut && !outcome.claimedPaid;
  if (lead && !isTest && !paymentReminder && (hotLead || warmLead)) {
    const to = whatsappRecipient(str(vars.whatsapp_number)) ?? whatsappRecipient(phone);
    if (!to) {
      whatsapp = { sent: false, reason: "no_whatsapp_number" };
    } else if (lead.follow_up_status !== "open") {
      whatsapp = { sent: false, reason: "already_sent_or_closed" };
    } else {
      const locked = await supabase
        .from("parent_calling_leads")
        .update({ follow_up_status: "link_sent" })
        .eq("id", lead.id)
        .eq("follow_up_status", "open")
        .select("id")
        .maybeSingle();
      if (locked.error) {
        console.error("WhatsApp lock failed", locked.error);
        whatsapp = { sent: false, reason: locked.error.message };
      } else if (!locked.data) {
        whatsapp = { sent: false, reason: "already_sent_or_closed" };
      } else {
        whatsapp = await sendPaymentLink(to);
        if (whatsapp.sent) {
          // Separate write: a missing column (migration not applied yet) must not undo the send.
          const dated = await supabase
            .from("parent_calling_leads")
            .update({ link_sent_at: new Date().toISOString() })
            .eq("id", lead.id);
          if (dated.error) console.error("link_sent_at update failed", dated.error.message);
        }
        if (!whatsapp.sent) {
          await supabase
            .from("parent_calling_leads")
            .update({ follow_up_status: "open" })
            .eq("id", lead.id)
            .eq("follow_up_status", "link_sent");
        }
      }
    }
  }

  // Payment-reminder call results: "I have paid" → flag for the team to verify (never
  // marked paid automatically); "send the link again" → resend it once.
  let payment: Record<string, unknown> | null = null;
  if (paymentReminder && phone && !isTest) {
    payment = {};
    const firstReport = !seenBefore;
    const saysPaid = outcome.claimedPaid || yesNoToBool(vars.payment_claimed) === true ||
      yesNoToBool(vars.payment_done) === true;
    if (saysPaid) {
      const flagged = await supabase
        .from("parent_calling_leads")
        .update({ payment_status: "pending", needs_human: true })
        .eq("phone", phone)
        .or("payment_status.is.null,payment_status.eq.not_paid")
        .select("id");
      payment.says_paid = true;
      payment.flagged = flagged.error ? flagged.error.message : (flagged.data?.length ?? 0) > 0;
    }
    // Will pay later / call later: next reminder on the day they named, else the next day.
    const laterText = str(vars.callback_time);
    if (!saysPaid && !optedOut && (laterText || outcome.tag === "callback")) {
      const now = new Date();
      const until = reminderCallbackDate(laterText, now);
      const snoozed = await supabase
        .from("parent_calling_leads")
        .update({ payment_reminder_snooze_until: until.toISOString() })
        .eq("phone", phone);
      payment.snoozed_until = snoozed.error ? `error: ${snoozed.error.message}` : istLabel(until);
    }
    // Said no (and really spoke, beyond a first "hello"): no more payment reminders. A call
    // with no conversation never lands here, so that parent is called again the next day.
    const parentTurns = Array.isArray(payload.interaction_transcript)
      ? payload.interaction_transcript.filter((m) => m.role === "user" && String(m.en_text ?? "").trim()).length
      : 0;
    if (outcome.tag === "cold" && !saysPaid && !laterText && parentTurns >= 2) {
      const dropped = await supabase
        .from("parent_calling_leads")
        .update({ lead_status: "not_interested" })
        .eq("phone", phone)
        .neq("lead_status", "do_not_call");
      payment.dropped_not_interested = dropped.error ? `error: ${dropped.error.message}` : true;
    }
    const wantsLink = yesNoToBool(vars.resend_link) === true ||
      (!saysPaid && outcome.tag === "hot_link_sent" && yesNoToBool(vars.link_agreed) === true);
    if (wantsLink && !optedOut && firstReport) {
      const to = whatsappRecipient(str(vars.whatsapp_number)) ?? whatsappRecipient(phone);
      whatsapp = to ? await sendPaymentLink(to) : { sent: false, reason: "no_whatsapp_number" };
      payment.link_resent = whatsapp.sent === true;
    }
  }

  // Auto-dialer lead: record the result so the dialer copies it to the leads sheet.
  if (callRow.attempt_id && str(meta.source) === "sheet_auto_dialer") {
    const dialer = await supabase
      .from("parent_calling_sheet_leads")
      .update({
        result_status: connectivityStatus,
        outcome_tag: outcomeTag ?? str(vars.outcome_tag),
        result_at: new Date().toISOString(),
        result_synced: false,
      })
      .eq("attempt_id", callRow.attempt_id);
    if (dialer.error) console.error("Dialer result update failed", dialer.error);
  }

  // Follow-up call placed by the dialer: show its result against the sheet lead.
  if (callRow.attempt_id && str(meta.source) === "followup_dialer" && str(meta.sheet_lead_id)) {
    const dialer = await supabase
      .from("parent_calling_sheet_leads")
      .update({
        result_status: connectivityStatus,
        outcome_tag: outcomeTag ?? str(vars.outcome_tag),
        result_at: new Date().toISOString(),
        result_synced: false,
      })
      .eq("sheet_lead_id", str(meta.sheet_lead_id));
    if (dialer.error) console.error("Follow-up sheet result update failed", dialer.error);
  }

  // Memory + next follow-up, for calls placed by parent-calling-dialer.
  let followup: FollowupResult | null = null;
  const instantOutbound = ["sheet_auto_dialer", "followup_dialer", "payment_reminder_dialer"].includes(str(meta.source) ?? "") ||
    isTest;
  if (phone && instantOutbound) {
    try {
      followup = await handleFollowups(supabase, {
        payload,
        meta,
        phone,
        parentName,
        vars,
        status: connectivityStatus,
        outcomeTag: outcomeTag ?? null,
        optedOut,
      });
    } catch (err) {
      console.error("Follow-up handling failed", err);
      followup = { error: err instanceof Error ? err.message : String(err) };
    }
  }

  const sheet = isTest ? { forwarded: false, reason: "test" } : await forwardToSheet(payload);

  // TeleCRM: every call (answered or not) goes on the parent's timeline. Never blocks the webhook.
  let telecrm: Record<string, unknown> | null = null;
  if (phone && !isTest && telecrmEnabled()) {
    telecrm = seenBefore ? { pushed: false, reason: "duplicate_report" } : await pushCallToTelecrm({
      phone,
      name: parentName ?? str(meta.parent_name),
      calledAt: new Date(),
      status: connectivityStatus,
      durationSec,
      outcome: paymentReminder
        ? ["Payment reminder call", outcomeTag, payment?.says_paid ? "parent says paid (verify)" : null].filter(Boolean).join(" · ")
        : outcomeTag ?? null,
      callbackTime: str(vars.callback_time),
      linkSent: whatsapp?.sent === true,
      summary: str(vars.call_summary),
      transcript: transcriptText(payload.interaction_transcript, 1000),
      attemptId: callRow.attempt_id ?? null,
    }).catch((err) => ({ pushed: false, error: String(err) }));
    // Our WhatsApp message to the parent, as its own timeline entry.
    if (!seenBefore && whatsapp?.sent === true) {
      const body = await templateText(whatsapp.template);
      await pushNoteToTelecrm({
        phone,
        name: null,
        at: new Date(),
        kind: "whatsapp",
        text: `WhatsApp to parent (SchoolCab, automatic) · ${istStamp(new Date())} IST\n${body ?? `[template ${whatsapp.template}]`}`,
      }).catch((err) => console.error("TeleCRM WhatsApp-out push failed", String(err)));
    }
  }

  if (isTest && phone) {
    const memory = await supabase.from("parent_calling_memory").select("*").eq("phone", phone).maybeSingle();
    const followups = await supabase
      .from("parent_calling_followups")
      .select("reason, attempt_no, due_at, status, error")
      .eq("phone", phone)
      .order("created_at");
    return jsonResponse({ ok: true, test: true, followup, memory: memory.data, followups: followups.data });
  }

  return jsonResponse({ ok: true, call: callWrite.data, lead, whatsapp, payment, followup, sheet, telecrm });
});

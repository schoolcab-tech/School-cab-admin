import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { pushNoteToTelecrm, istStamp } from "../_shared/telecrm.ts";

// Meta WhatsApp Cloud API webhook for the number that sends the payment link.
// Every message a parent sends (text, button tap, photo/document caption, voice note)
// is added to the parent's TeleCRM lead timeline. Delivery failures of our own messages
// are added too. Read receipts and "delivered" are ignored (too noisy).
//
// Meta setup: App → WhatsApp → Configuration → Webhook
//   Callback URL: https://<project>.supabase.co/functions/v1/parent-whatsapp-webhook
//   Verify token: the value of the secret WHATSAPP_VERIFY_TOKEN
//   Subscribe to the "messages" and "standby" fields.
// "standby" arrives when another responder (Meta Business Agent, the AI) owns the thread:
//   - message_echoes (the agent's replies) are logged as "WhatsApp from Business Agent";
//   - inbound messages are logged like normal parent messages, deduped by message id;
//   - statuses are ignored; nothing is ever sent back from a standby event.
// Secrets: WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET (App settings → Basic → App secret;
// used to check Meta's signature), plus the TELECRM_* secrets.

const env = (k: string) => (Deno.env.get(k) ?? "").trim();
type Row = Record<string, any>;

function toPhone(waId: string): string | null {
  const d = String(waId ?? "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) return `+${d}`;
  if (d.length === 10) return `+91${d}`;
  return d ? `+${d}` : null;
}

async function validSignature(raw: string, header: string | null): Promise<boolean> {
  const secret = env("WHATSAPP_APP_SECRET");
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = header.slice(7);
  if (given.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

function messageText(m: Row): string {
  switch (m.type) {
    case "text":
      return m.text?.body ?? "";
    case "button":
      return `[tapped button] ${m.button?.text ?? ""}`;
    case "interactive":
      return `[chose] ${m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? ""}`;
    case "image":
    case "video":
    case "document":
      return `[sent ${m.type}${m[m.type]?.filename ? ` "${m[m.type].filename}"` : ""}]${
        m[m.type]?.caption ? ` ${m[m.type].caption}` : ""
      }`;
    case "audio":
      return "[sent a voice note]";
    case "location":
      return `[sent location] ${m.location?.name ?? ""} ${m.location?.address ?? ""} (${m.location?.latitude}, ${m.location?.longitude})`;
    case "reaction":
      return `[reacted ${m.reaction?.emoji ?? ""}]`;
    default:
      return `[${m.type ?? "message"}]`;
  }
}


// ---- Dedupe by WhatsApp message id ----
// In memory per isolate, plus the table whatsapp_webhook_seen when it exists
// (migration 20261217090000_whatsapp_webhook_seen.sql). Without the table, only the
// in-memory check runs.
const seenLocal = new Map<string, number>();
let seenTableMissing = false;

async function firstSighting(id: string | undefined): Promise<boolean> {
  if (!id) return true;
  const now = Date.now();
  for (const [k, t] of seenLocal) if (now - t > 6 * 3600_000) seenLocal.delete(k);
  if (seenLocal.has(id)) return false;
  seenLocal.set(id, now);
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (seenTableMissing || !url || !key) return true;
  try {
    const r = await fetch(`${url}/rest/v1/whatsapp_webhook_seen?on_conflict=message_id`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "resolution=ignore-duplicates,return=representation",
      },
      body: JSON.stringify({ message_id: id }),
      signal: AbortSignal.timeout(5_000),
    });
    if (r.status === 404 || r.status === 400) {
      const t = await r.text();
      if (/whatsapp_webhook_seen|PGRST20|42P01/.test(t)) seenTableMissing = true;
      return true;
    }
    if (!r.ok) return true;
    const rows = await r.json().catch(() => null);
    return !Array.isArray(rows) || rows.length > 0; // [] = already there
  } catch {
    return true;
  }
}

// ---- Rendering of Business Agent echoes (the body sent to POST /messages) ----
function echoText(e: Row): string {
  const m: Row = e.message ?? e;
  switch (m.type) {
    case "text":
      return m.text?.body ?? "";
    case "interactive": {
      const i: Row = m.interactive ?? {};
      const parts: string[] = [];
      if (i.header?.text) parts.push(i.header.text);
      if (i.body?.text) parts.push(i.body.text);
      if (i.footer?.text) parts.push(i.footer.text);
      const a: Row = i.action ?? {};
      const buttons: string[] = [];
      for (const b of a.buttons ?? []) {
        const t = b.reply?.title ?? b.title ?? b.text;
        if (t) buttons.push(t);
      }
      for (const sec of a.sections ?? []) for (const row of sec.rows ?? []) if (row.title) buttons.push(row.title);
      if (a.button) buttons.unshift(a.button);
      if (a.parameters?.flow_cta) buttons.push(a.parameters.flow_cta);
      if (a.parameters?.display_text) buttons.push(a.parameters.display_text);
      if (buttons.length) parts.push(`[buttons] ${buttons.join(" | ")}`);
      return parts.join("\n") || "[interactive]";
    }
    case "template": {
      const t: Row = m.template ?? {};
      const params: string[] = [];
      for (const c of t.components ?? []) {
        for (const p of c.parameters ?? []) {
          const v = p.text ?? p.payload ?? p.currency?.fallback_value ?? p.date_time?.fallback_value;
          if (v != null && v !== "") params.push(String(v));
          else if (p.type) params.push(`[${p.type}]`);
        }
      }
      // Fill the approved body text when Meta includes the template definition.
      const bodyDef = (e.template?.components ?? []).find((c: Row) => String(c.type).toUpperCase() === "BODY")?.text;
      const bodyParams = (t.components ?? []).find((c: Row) => String(c.type).toLowerCase() === "body")?.parameters ?? [];
      const filled = bodyDef
        ? String(bodyDef).replace(/\{\{(\w+)\}\}/g, (all: string, k: string) => {
          const byName = bodyParams.find((p: Row) => p.parameter_name === k);
          const p = byName ?? bodyParams[Number(k) - 1];
          return p?.text ?? all;
        })
        : null;
      return [`[template ${t.name ?? e.template?.name ?? ""}]`, filled, params.length ? `Params: ${params.join(" | ")}` : null]
        .filter(Boolean).join("\n");
    }
    case "image":
    case "video":
    case "document":
    case "audio":
    case "sticker":
      return `[sent ${m.type}]${m[m.type]?.caption ? ` ${m[m.type].caption}` : ""}`;
    default:
      return `[${m.type ?? "message"}]`;
  }
}

function compact(x: unknown): string {
  try {
    return JSON.stringify(x).slice(0, 3000);
  } catch {
    return String(x).slice(0, 3000);
  }
}

// change.field == "standby": Meta Business Agent owns the thread. Log only.
async function handleStandby(value: Row): Promise<Row[]> {
  const sb: Row = value.standby ?? value;
  console.log("WhatsApp standby", compact(sb));
  const out: Row[] = [];
  const names = new Map<string, string>();
  for (const c of sb.contacts ?? []) if (c.wa_id) names.set(c.wa_id, c.profile?.name ?? "");

  for (const m of sb.messages ?? []) {
    const phone = toPhone(m.from);
    if (!phone) continue;
    if (!(await firstSighting(m.id))) {
      out.push({ standby: "message", last4: phone.slice(-4), skipped: "duplicate" });
      continue;
    }
    const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
    const text = `WhatsApp from parent · ${istStamp(at)} IST\n${messageText(m)}`.slice(0, 4000);
    const r = await pushNoteToTelecrm({ phone, name: names.get(m.from) || null, at, text, kind: "whatsapp" });
    if (!r.pushed) console.error("WhatsApp standby → TeleCRM not pushed", phone.slice(-4), compact(r).slice(0, 300));
    out.push({ standby: "message", last4: phone.slice(-4), type: m.type, ...r });
  }

  for (const e of sb.message_echoes ?? []) {
    const phone = toPhone(e.message?.to ?? e.to);
    if (!phone) continue;
    if (!(await firstSighting(e.id ? `echo:${e.id}` : undefined))) {
      out.push({ standby: "echo", last4: phone.slice(-4), skipped: "duplicate" });
      continue;
    }
    const at = e.timestamp ? new Date(Number(e.timestamp) * 1000) : new Date();
    const text = `WhatsApp from Business Agent · ${istStamp(at)} IST: ${echoText(e)}`.slice(0, 4000);
    const r = await pushNoteToTelecrm({ phone, name: null, at, text, kind: "whatsapp" });
    if (!r.pushed) console.error("WhatsApp echo → TeleCRM not pushed", phone.slice(-4), compact(r).slice(0, 300));
    out.push({ standby: "echo", last4: phone.slice(-4), type: e.message?.type, ...r });
  }
  // sb.statuses: ignored on purpose.
  return out;
}

serve(async (req) => {
  const url = new URL(req.url);

  // Meta's one-time verification when the webhook URL is saved.
  if (req.method === "GET") {
    const ok = url.searchParams.get("hub.mode") === "subscribe" &&
      !!env("WHATSAPP_VERIFY_TOKEN") &&
      url.searchParams.get("hub.verify_token") === env("WHATSAPP_VERIFY_TOKEN");
    return ok
      ? new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 })
      : new Response("Forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const raw = await req.text();
  if (!(await validSignature(raw, req.headers.get("x-hub-signature-256")))) {
    console.error("WhatsApp webhook: bad or missing signature");
    return new Response("Unauthorized", { status: 401 });
  }

  let body: Row = {};
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("ok", { status: 200 });
  }

  const results: Row[] = [];
  console.log("WhatsApp webhook POST", compact({
    top: Object.keys(body),
    fields: (body.entry ?? []).flatMap((e: Row) => (e.changes ?? []).map((c: Row) => c.field)),
    field: body.field,
  }));
  // The Meta dashboard "Test" button sends a bare { field, value } sample, without entry[].
  const entries: Row[] = body.entry ?? (body.field && body.value ? [{ changes: [{ field: body.field, value: body.value }] }] : []);
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      {
        const v0: Row = change.value ?? {};
        console.log("WhatsApp webhook change", compact({
          field: change.field,
          keys: Object.keys(v0),
          standbyKeys: v0.standby ? Object.keys(v0.standby) : undefined,
          messages: (v0.messages ?? []).map((m: Row) => ({ type: m.type, last4: String(m.from ?? "").slice(-4) })),
          statuses: (v0.statuses ?? []).map((s: Row) => ({ status: s.status, last4: String(s.recipient_id ?? "").slice(-4) })),
        }));
        if (change.field !== "messages" && change.field !== "standby") console.log("WhatsApp other field", compact(v0));
      }
      if (change.field === "standby") {
        results.push(...(await handleStandby(change.value ?? {})));
        continue; // never reply, never log statuses
      }
      const v = change.value ?? {};
      const names = new Map<string, string>();
      for (const c of v.contacts ?? []) if (c.wa_id) names.set(c.wa_id, c.profile?.name ?? "");

      for (const m of v.messages ?? []) {
        const phone = toPhone(m.from);
        if (!phone) continue;
        if (!(await firstSighting(m.id))) {
          results.push({ last4: phone.slice(-4), type: m.type, skipped: "duplicate" });
          continue;
        }
        const at = m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date();
        const text = `WhatsApp from parent · ${istStamp(at)} IST\n${messageText(m)}`.slice(0, 4000);
        const r = await pushNoteToTelecrm({ phone, name: names.get(m.from) || null, at, text, kind: "whatsapp" });
        if (!r.pushed) console.error("WhatsApp → TeleCRM not pushed", phone.slice(-4), JSON.stringify(r).slice(0, 300));
        results.push({ last4: phone.slice(-4), type: m.type, ...r });
      }

      for (const s of v.statuses ?? []) {
        if (s.status !== "failed") continue;
        const phone = toPhone(s.recipient_id);
        if (!phone) continue;
        const at = s.timestamp ? new Date(Number(s.timestamp) * 1000) : new Date();
        const why = (s.errors ?? []).map((e: Row) => e.title ?? e.message ?? e.code).join("; ");
        const r = await pushNoteToTelecrm({
          phone,
          name: null,
          at,
          text: `WhatsApp to parent FAILED · ${istStamp(at)} IST${why ? `\n${why}` : ""}`,
          kind: "whatsapp",
        });
        results.push({ last4: phone.slice(-4), status: "failed", ...r });
      }
    }
  }

  // Always 200 so Meta does not keep retrying; problems are in the logs.
  return new Response(JSON.stringify({ ok: true, results }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
});

// TeleCRM Sync API (https://docs.telecrm.in, OpenAPI: /openapi/sync.yaml).
// Writes each parent call to the parent's lead timeline as a custom action.
//
// Secrets:
//   TELECRM_ENABLED=true        switch (default off)
//   TELECRM_TOKEN               Bearer token (Integrations → Website → Generate New Token)
//   TELECRM_ENTERPRISE_ID       enterprise id from the TeleCRM URLs / integration page
//   TELECRM_ACTION_CODE         custom action code, e.g. "1004" (Workspace Settings → Custom Actions)
//   TELECRM_NOTE_FIELD          api name of the action's long text field (default "note")
//   TELECRM_MAX_CHARS           cap on the text (default 8000)

const BASE = "https://next.telecrm.in/autoupdate/v2";
const env = (k: string) => (Deno.env.get(k) ?? "").trim();

export const telecrmEnabled = () => env("TELECRM_ENABLED").toLowerCase() === "true";

export type CallForCrm = {
  phone: string; // +91XXXXXXXXXX
  name: string | null;
  calledAt: Date;
  status: string | null; // connected / no_answer / busy / failed
  durationSec: number | null;
  outcome: string | null;
  callbackTime: string | null;
  linkSent: boolean | null;
  summary: string | null;
  transcript: string; // "Aakash: … / Parent: …" lines
  attemptId: string | null;
};

// Tolerates a token pasted with quotes or a "Bearer " prefix.
const token = () => env("TELECRM_TOKEN").replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "").trim();

async function call(method: string, path: string, body?: unknown) {
  const r = await fetch(`${BASE}/enterprise/${env("TELECRM_ENTERPRISE_ID")}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  return { status: r.status, ok: r.ok, data };
}

// Async API (https://docs.telecrm.in/async-api/create-or-update-lead): one call creates or
// updates the lead (matched on phone) and appends the actions. Used when the token is an
// Async token (the Sync API answers those with 401), or when TELECRM_API=async.
const ASYNC_URL = () => `https://next-api.telecrm.in/enterprise/${env("TELECRM_ENTERPRISE_ID")}/autoupdatelead`;
let syncRejected = false;
const useAsync = () => env("TELECRM_API").toLowerCase() === "async" || syncRejected;

async function asyncPost(body: unknown) {
  const r = await fetch(ASYNC_URL(), {
    method: "POST",
    headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await r.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch { /* plain text */ }
  return { status: r.status, ok: r.ok, data };
}

async function pushAsync(phone: string, name: string | null, code: string, field: string, text: string) {
  const fields: Record<string, string> = { phone: phone.replace(/^\+/, "") };
  if (name) fields.name = name;
  const r = await asyncPost({
    fields,
    actions: [{ type: code.startsWith("ACTION_") ? code : `ACTION_${code}`, fields: spread(field, text) }],
  });
  if (!r.ok || r.data?.status === "Error") {
    throw new Error(`async ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
  }
  return { pushed: true, api: "async", lead_id: r.data?.modifiedLeadIds?.[0] ?? null, status: r.data?.status };
}

// TeleCRM text fields hold at most 1024 characters. TELECRM_NOTE_FIELD may list several
// fields ("conversation,conversation_2,conversation_3"): the text is split across them
// in order, at line breaks where possible. TELECRM_FIELD_MAX sets the size (default 1000).
function spread(fieldList: string, text: string): Record<string, string> {
  const fields = fieldList.split(",").map((f) => f.trim()).filter(Boolean);
  const size = Number(env("TELECRM_FIELD_MAX") || "1000") || 1000;
  const out: Record<string, string> = {};
  let rest = text;
  fields.forEach((f, i) => {
    if (!rest) return;
    const last = i === fields.length - 1;
    if (rest.length <= size) {
      out[f] = rest;
      rest = "";
      return;
    }
    if (last) {
      out[f] = `${rest.slice(0, size - 12)}\n… (cut off)`;
      rest = "";
      return;
    }
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.6) cut = size;
    out[f] = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n/, "");
  });
  return out;
}

export function istStamp(d: Date) {
  const t = new Date(d.getTime() + 330 * 60_000).toISOString(); // YYYY-MM-DDTHH:mm:ss
  return `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)} ${t.slice(11, 19)}`;
}

export function callNote(c: CallForCrm): string {
  const max = Number(env("TELECRM_MAX_CHARS") || "8000") || 8000;
  const mins = c.durationSec ? `${Math.floor(c.durationSec / 60)}m ${c.durationSec % 60}s` : null;
  const head = [
    `AI call (Aakash) · ${istStamp(c.calledAt)} IST`,
    `Status: ${c.status ?? "unknown"}${mins ? ` · ${mins}` : ""}`,
    c.outcome ? `Outcome: ${c.outcome}` : null,
    c.linkSent ? "Payment link: sent on WhatsApp" : null,
    c.callbackTime ? `Asked to call back: ${c.callbackTime}` : null,
    c.summary ? `Summary: ${c.summary}` : null,
  ].filter(Boolean).join("\n");
  if (!c.transcript.trim()) return head;
  const full = `${head}\n\nConversation:\n${c.transcript}`;
  return full.length <= max ? full : `${full.slice(0, max - 40)}\n… (cut, call ${c.attemptId ?? ""})`;
}

function leadIdOf(x: any): string | null {
  return x?.lead_id ?? x?.leadId ?? x?.id ?? x?._id ?? x?.fields?.leadId ?? x?.fields?.lead_id ?? x?.fields?.id ?? null;
}

async function findLead(phone: string): Promise<string | null> {
  for (const p of [phone, phone.replace(/^\+/, ""), phone.slice(-10)]) {
    const r = await call("POST", "/lead/search?limit=1", { fields: { phone: p } });
    if (!r.ok) throw new Error(`search ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    const id = leadIdOf(r.data?.data?.[0]);
    if (id) return id;
  }
  return null;
}

// Adds the call to the parent's TeleCRM lead, creating the lead if there is none.
// Never throws: returns what happened.
export function pushCallToTelecrm(c: CallForCrm): Promise<Record<string, unknown>> {
  return pushNoteToTelecrm({ phone: c.phone, name: c.name, at: c.calledAt, text: callNote(c) });
}

// One timeline entry (custom action) on the parent's lead. kind "whatsapp" uses
// TELECRM_WA_ACTION_CODE / TELECRM_WA_NOTE_FIELD when set, else the call action.
export async function pushNoteToTelecrm(n: {
  phone: string;
  name: string | null;
  at: Date;
  text: string;
  kind?: "call" | "whatsapp";
}): Promise<Record<string, unknown>> {
  if (!telecrmEnabled()) return { pushed: false, reason: "TELECRM_ENABLED is not true" };
  const missing = ["TELECRM_TOKEN", "TELECRM_ENTERPRISE_ID", "TELECRM_ACTION_CODE"].filter((k) => !env(k));
  if (missing.length) return { pushed: false, reason: `missing ${missing.join(", ")}` };
  const wa = n.kind === "whatsapp";
  const code = (wa && env("TELECRM_WA_ACTION_CODE")) || env("TELECRM_ACTION_CODE");
  const field = (wa && env("TELECRM_WA_NOTE_FIELD")) || env("TELECRM_NOTE_FIELD") || "note";
  const c = { phone: n.phone, name: n.name };
  try {
    if (useAsync()) return await pushAsync(c.phone, c.name, code, field, n.text);
    // No created_on: TeleCRM actions can refuse back-dated entries; the time is in the text.
    const action = { type: code.replace(/^ACTION_/i, ""), fields: spread(field, n.text) };
    let leadId: string | null;
    try {
      leadId = await findLead(c.phone);
    } catch (err) {
      if (/^search 401/.test(String((err as Error)?.message))) {
        syncRejected = true; // an Async token: use the Async API from now on
        return await pushAsync(c.phone, c.name, code, field, n.text);
      }
      throw err;
    }
    if (!leadId) {
      const created = await call("POST", "/lead", {
        fields: { name: c.name || "Parent", phone: c.phone },
        actions: [action],
      });
      if (created.ok) {
        return { pushed: true, lead_id: leadIdOf(created.data), created_lead: true, actions: created.data?.actions, remarks: created.data?.remarks };
      }
      if (created.status !== 409) throw new Error(`create ${created.status}: ${JSON.stringify(created.data).slice(0, 300)}`);
      leadId = await findLead(c.phone);
      if (!leadId) throw new Error("lead exists but search did not return its id");
    }
    const r = await call("POST", `/lead/${leadId}/action`, { actions: [action] });
    if (!r.ok) throw new Error(`action ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
    const status = r.data?.actions?.[0]?.status ?? r.data?.[0]?.actions?.[0]?.status;
    return { pushed: status !== "IGNORED", lead_id: leadId, status, remarks: r.data?.remarks ?? r.data?.[0]?.remarks };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("TeleCRM push failed", c.phone.slice(-4), message);
    return { pushed: false, error: message };
  }
}

// If the token is a JWT, its readable part (not the signature) often names the workspace
// it belongs to. Returns claim names, plus values that look like ids or dates (no secrets).
function tokenClaims() {
  const t = token();
  if ((t.match(/\./g) ?? []).length !== 2) return null;
  try {
    const b = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const p = JSON.parse(atob(b + "=".repeat((4 - (b.length % 4)) % 4)));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) {
      out[k] = typeof v === "number" || (typeof v === "string" && /^[0-9a-f]{24}$|^\d{10}$/i.test(v)) ? v : typeof v;
    }
    return out;
  } catch {
    return "not readable";
  }
}

// For setup: the custom actions (codes and their fields) and lead fields in the workspace.
export async function telecrmCheck(samplePhone?: string) {
  const missing = ["TELECRM_TOKEN", "TELECRM_ENTERPRISE_ID"].filter((k) => !env(k));
  if (missing.length) return { ok: false, reason: `missing ${missing.join(", ")}` };
  const actions = await call("GET", "/custom-actions?detail=true");
  // Probe the Async API with an empty body: a valid Async token gets 400 (bad body),
  // a wrong token 403. Nothing is written.
  const asyncProbe = await asyncPost({});
  const tokenType = actions.ok ? "sync" : asyncProbe.status === 400 ? "async" : "invalid (or wrong enterprise id)";
  const fields = await call("GET", "/custom-fields");
  const sample = samplePhone ? await call("POST", "/lead/search?limit=1", { fields: { phone: samplePhone } }) : null;
  return {
    ok: actions.ok || asyncProbe.status === 400,
    token_type: tokenType,
    token_claims: tokenClaims(),
    async_probe: { status: asyncProbe.status, body: String(JSON.stringify(asyncProbe.data)).slice(0, 200) },
    enabled: telecrmEnabled(),
    action_code: env("TELECRM_ACTION_CODE") || null,
    token_shape: { length: token().length, dots: (token().match(/\./g) ?? []).length, starts: token().slice(0, 3) },
    note_field: env("TELECRM_NOTE_FIELD") || "note",
    custom_actions: actions.data,
    lead_fields: fields.ok
      ? (fields.data?.customFields ?? fields.data)?.map?.((f: any) => ({ apiName: f.apiName, type: f.type, isLeadid: f.isLeadid })) ?? fields.data
      : fields.data,
    sample_search: sample ? { status: sample.status, data: sample.data } : undefined,
  };
}

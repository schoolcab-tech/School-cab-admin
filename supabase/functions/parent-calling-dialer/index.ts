import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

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
//   DIALER_DRY_RUN ("true" = only report who would be called; no calls, no sheet or table changes).
// To call a lead again, type "retry" in its call_status cell.
// POST {"force": true} with the dialer secret skips the 08:00–22:00 check (for testing).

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

  set(rowIndex: number, colIndex: number, value: string) {
    this.updates.push({ range: `${this.tab}!${colLetter(colIndex)}${rowIndex + 1}`, values: [[value]] });
  }

  async flush() {
    if (!this.updates.length) return;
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

async function placeCall(phone: string, parentName: string, source: string, sheetLeadId: string) {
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
      agent_variables: { parent_name: parentName, child_name: "", lead_source: source },
    },
    user_config: { user_phone_number: phone },
    webhook_config: {
      url: WEBHOOK_URL,
      metadata: {
        source: "sheet_auto_dialer",
        sheet_lead_id: sheetLeadId,
        user_phone_number: phone,
        parent_name: parentName,
      },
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

// ---------- main ----------

serve(async (req) => {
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
  if (!force && !inCallingWindow()) {
    return json({ ok: true, skipped: "outside 08:00–22:00 IST", at: istString() });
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
  const maxCalls = Number(env("DIALER_MAX_CALLS_PER_RUN") || "10");
  const startAfter = env("DIALER_START_AFTER") ? Date.parse(env("DIALER_START_AFTER")) : null;

  const sheet = new Sheet(await googleToken(), env("LEADS_SHEET_ID"), env("LEADS_SHEET_TAB") || "Sheet1");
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

    let status: string;
    if (!phone || cell(r, phoneCol).toLowerCase().includes("test lead")) status = "skipped_invalid";
    else if (!retry && startAfter && Number.isFinite(created) && created < startAfter) status = "skipped_existing";
    else if (!retry && noteCols.some((i) => cell(r, i))) status = "skipped_manual";
    else status = "calling";

    if (status === "calling") {
      const dnc = await db.get(
        `parent_calling_leads?select=id&phone=eq.${encodeURIComponent(phone!)}&outcome_tag=eq.do_not_call&limit=1`,
      );
      if (dnc.length) status = "skipped_dnc";
      else if (!retry) {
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
      const attemptId = await placeCall(phone!, firstName(fullName), leadSource(platform), leadId);
      await db.send(`parent_calling_sheet_leads?sheet_lead_id=eq.${encodeURIComponent(leadId)}`, "PATCH", {
        status: "called",
        attempt_id: attemptId,
        called_at: now.toISOString(),
      });
      sheet.set(ri, ourCol[STATUS_COL], "called");
      sheet.set(ri, ourCol[CALLED_AT_COL], istString(now));
      sheet.set(ri, ourCol[ATTEMPT_COL], attemptId);
      summary.push({ row: ri + 1, status: "called", attemptId });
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

  await sheet.flush();
  if (syncedIds.length) {
    await db.send(`parent_calling_sheet_leads?id=in.(${syncedIds.join(",")})`, "PATCH", { result_synced: true });
  }

  return json({ ok: true, at: istString(), dryRun, calls, resultsSynced: syncedIds.length, rows: summary });
});

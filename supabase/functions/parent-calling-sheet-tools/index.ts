import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { callNote, CallForCrm, pushCallToTelecrm, telecrmCheck } from "../_shared/telecrm.ts";

// Read-only tools for the leads spreadsheet (LEADS_SHEET_ID), protected by the
// same x-dialer-secret as parent-calling-dialer.
//
// POST {"action": "build", "dry_run": true|false}
//   Writes parents who still need the link into a new "Link Pending Calls" tab (see build()).
//
// POST {"action": "inspect"}
//   Reads every tab and returns: tab names, header rows, row counts, the values
//   of status / notes / link / payment / outcome columns with counts, and a
//   proposed list of parents who have not been sent the pre-booking link,
//   checked against parent_calling_leads (link sent, hot, do-not-call).
//   Nothing is written to the sheet or the database, and nobody is called.
//   Only "build" (without dry_run) writes, and only to the "Link Pending Calls" tab.

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const env = (k: string) => (Deno.env.get(k) ?? "").trim();

const dbHeaders = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" };

async function dbGet(path: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let offset = 0; offset < 20000; offset += 1000) {
    const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      headers: { ...dbHeaders, Range: `${offset}-${offset + 999}` },
    });
    if (!r.ok) throw new Error(`${path.split("?")[0]}: ${await r.text()}`);
    const page = await r.json();
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}

async function rpc(name: string): Promise<any> {
  const r = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, { method: "POST", headers: dbHeaders, body: "{}" });
  if (!r.ok) throw new Error(`${name}: ${await r.text()}`);
  return r.json();
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// ---------- Google Sheets (service account), same as parent-calling-dialer ----------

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
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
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

async function readAllTabs(token: string, sheetId: string): Promise<{ title: string; values: string[][] }[]> {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}`;
  const meta = await fetch(`${base}?fields=sheets.properties(title,sheetId,hidden)`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const metaBody = await meta.json();
  if (!meta.ok) throw new Error(`Sheet list: ${JSON.stringify(metaBody)}`);
  const titles: string[] = (metaBody.sheets ?? []).map((s: Row) => s.properties.title);
  if (!titles.length) return [];
  const qs = titles.map((t) => `ranges=${encodeURIComponent(`'${t.replace(/'/g, "''")}'!A1:ZZ`)}`).join("&");
  const r = await fetch(`${base}/values:batchGet?${qs}&valueRenderOption=FORMATTED_VALUE`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`Sheet read: ${JSON.stringify(body)}`);
  return titles.map((title, i) => ({ title, values: (body.valueRanges?.[i]?.values ?? []) as string[][] }));
}

// ---------- analysis ----------

function normalizePhone(raw: string): string | null {
  const cleaned = String(raw ?? "").replace(/^p:/i, "").trim();
  if (!cleaned || /test|dummy/i.test(cleaned)) return null;
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits[2])) return `+${digits}`;
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits[1])) return `+91${digits.slice(1)}`;
  return null;
}

const STATUSY = /status|note|remark|comment|link|pay|paid|outcome|result|call|follow|disposition|interest|response|feedback|stage|converted|booked|whatsapp/i;
const PHONEY = /phone|mobile|number|contact|whatsapp/i;
const NAMEY = /name/i;

// A row "already has the link" if any of its cells says so.
const LINK_SENT = /link\s*(sent|shared|bhej|diya|send\s*kar)|sent\s*(the\s*)?link|payment\s*(done|received|link)|\bpaid\b|pre-?booked|prebooking\s*done|converted|\bbooked\b|hot_link_sent|link_sent/i;
const DNC = /do[\s_-]*not[\s_-]*call|\bdnc\b|don'?t\s*call|wrong\s*(number|no)|invalid|not\s*(a\s*)?parent|spam/i;
const NOT_INTERESTED = /not[\s_-]*interested|no\s*interest|not\s*required|already\s*(have|has|using)|cold\b/i;

function topValues(values: string[], limit = 20) {
  const counts = new Map<string, number>();
  for (const v of values) {
    const k = v.trim().slice(0, 60);
    if (!k) continue;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit));
}

async function analyse() {
  const token = await googleToken();
  const tabs = await readAllTabs(token, env("LEADS_SHEET_ID"));

  // Database view of every phone.
  const leads = await dbGet(
    "parent_calling_leads?select=phone,follow_up_status,outcome_tag,link_agreed,lead_status,connectivity_status",
  );
  const dbByPhone = new Map<string, Row>();
  for (const l of leads) if (l.phone) dbByPhone.set(l.phone, l);
  const dialed = await dbGet("parent_calling_sheet_leads?select=phone,status,result_status,outcome_tag");
  const dialedPhones = new Set(dialed.filter((d) => d.status === "called").map((d) => d.phone));

  type Person = { phone: string; name: string; tabs: Set<string>; linkInSheet: boolean; dncInSheet: boolean; notInterestedInSheet: boolean };
  const people = new Map<string, Person>();
  const tabReports: Row[] = [];
  let invalidPhoneRows = 0;

  for (const { title, values } of tabs) {
    if (!values.length) {
      tabReports.push({ tab: title, rows: 0 });
      continue;
    }
    const header = values[0].map((h) => String(h ?? "").trim());
    const width = Math.max(header.length, ...values.map((r) => r.length));
    const colsAll = Array.from({ length: width }, (_, i) => i);
    const label = (i: number) => header[i] || `(blank col ${i + 1})`;

    // Phone column: a phone-like header with the most valid numbers, else any column with most valid numbers.
    const validCount = (i: number) => values.slice(1).filter((r) => normalizePhone(r[i] ?? "")).length;
    const byValid = colsAll.map((i) => ({ i, n: validCount(i) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
    const phoneCol = byValid.find((x) => PHONEY.test(header[x.i] ?? ""))?.i ?? byValid[0]?.i ?? -1;
    const nameCol = colsAll.find((i) => NAMEY.test(header[i] ?? "") && !/ad_?name|adset|campaign|form/i.test(header[i])) ?? -1;
    const statusCols = colsAll.filter((i) =>
      i !== phoneCol && i !== nameCol && (STATUSY.test(header[i] ?? "") || !header[i]) &&
      values.slice(1).some((r) => String(r[i] ?? "").trim())
    );

    const columns: Row = {};
    for (const i of statusCols) columns[label(i)] = topValues(values.slice(1).map((r) => String(r[i] ?? "")));

    let rowsWithPhone = 0;
    let shiftedRows = 0;
    for (const r of values.slice(1)) {
      // Some rows are shifted by a column or two: try the phone column, its neighbours,
      // then any "p:+91…" cell.
      let phone = phoneCol >= 0 ? normalizePhone(r[phoneCol] ?? "") : null;
      let shift = 0;
      for (const d of [1, -1, 2, -2]) {
        if (phone || phoneCol < 0) break;
        const c = String(r[phoneCol + d] ?? "");
        if (/^p:|^\+?91|^[6-9]\d{9}$/.test(c.trim())) {
          phone = normalizePhone(c);
          if (phone) shift = d;
        }
      }
      if (!phone) {
        const c = r.find((x) => /^p:\s*\+?\d/.test(String(x ?? "").trim()));
        if (c) phone = normalizePhone(c);
      }
      if (phone && shift) shiftedRows++;
      if (!phone) {
        if (r.some((c) => String(c ?? "").trim())) invalidPhoneRows++;
        continue;
      }
      rowsWithPhone++;
      const text = r.map((c) => String(c ?? "")).join(" | ");
      const p = people.get(phone) ?? {
        phone,
        name: "",
        tabs: new Set<string>(),
        linkInSheet: false,
        dncInSheet: false,
        notInterestedInSheet: false,
      };
      p.tabs.add(title);
      if (!p.name && nameCol >= 0) p.name = String(r[nameCol + shift] ?? "").trim();
      if (LINK_SENT.test(text)) p.linkInSheet = true;
      if (DNC.test(text)) p.dncInSheet = true;
      if (NOT_INTERESTED.test(text)) p.notInterestedInSheet = true;
      people.set(phone, p);
    }

    tabReports.push({
      tab: title,
      rows: values.length - 1,
      rows_with_valid_phone: rowsWithPhone,
      rows_shifted: shiftedRows,
      headers: header.map((h, i) => h || `(blank ${i + 1})`),
      phone_column: phoneCol >= 0 ? label(phoneCol) : null,
      name_column: nameCol >= 0 ? label(nameCol) : null,
      status_like_columns: columns,
    });
  }

  // Classify every unique phone.
  const buckets: Record<string, Person[]> = {
    link_sent_db: [],
    link_sent_sheet: [],
    do_not_call: [],
    not_interested: [],
    candidates: [],
  };
  for (const p of people.values()) {
    const db = dbByPhone.get(p.phone);
    const dbLink = db && (db.follow_up_status !== "open" || db.outcome_tag === "hot_link_sent");
    const dbDnc = db && (db.outcome_tag === "do_not_call" || db.outcome_tag === "invalid" || db.lead_status === "do_not_call");
    const dbNotInterested = db &&
      (db.lead_status === "not_interested" || ["cold", "not_serviceable"].includes(db.outcome_tag));
    if (dbDnc || p.dncInSheet) buckets.do_not_call.push(p);
    else if (dbLink) buckets.link_sent_db.push(p);
    else if (p.linkInSheet) buckets.link_sent_sheet.push(p);
    else if (dbNotInterested || p.notInterestedInSheet) buckets.not_interested.push(p);
    else buckets.candidates.push(p);
  }

  const sample = (list: Person[], n = 15) =>
    list.slice(0, n).map((p) => ({
      name: p.name.split(/\s+/)[0] ?? "",
      last4: p.phone.slice(-4),
      tabs: [...p.tabs],
      called_by_dialer_before: dialedPhones.has(p.phone),
    }));
  const lastResult: Record<string, number> = {};
  for (const p of buckets.candidates) {
    const db = dbByPhone.get(p.phone);
    const k = !db ? "never_called" : [db.connectivity_status ?? "unknown", db.outcome_tag].filter(Boolean).join(" · ");
    lastResult[k] = (lastResult[k] ?? 0) + 1;
  }
  const perTab: Record<string, number> = {};
  for (const p of buckets.candidates) for (const t of p.tabs) perTab[t] = (perTab[t] ?? 0) + 1;

  const report = {
    ok: true,
    tabs: tabReports,
    invalid_or_missing_phone_rows: invalidPhoneRows,
    unique_valid_phones: people.size,
    db_leads: leads.length,
    counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
    candidates_called_by_dialer_before: buckets.candidates.filter((p) => dialedPhones.has(p.phone)).length,
    candidates_per_tab: perTab,
    candidates_by_last_result: lastResult,
    candidate_sample: sample(buckets.candidates),
    link_sent_sheet_sample: sample(buckets.link_sent_sheet, 5),
    not_interested_sample: sample(buckets.not_interested, 5),
  };
  return { report, candidates: buckets.candidates, dbByPhone, token };
}

async function inspect() {
  return (await analyse()).report;
}

// ---------- build: the "Link Pending Calls" tab ----------

const LINK_TAB = "Link Pending Calls";
const LINK_HEADERS = [
  "id", "created_time", "full_name", "phone_number", "source_tabs", "last_result",
  "call_status", "called_at", "sarvam_attempt_id", "call_result",
];

// Candidates (no link sent, not do-not-call, not cold / not interested), minus anyone
// called in the last 2 days or with a follow-up already queued. Writes only new rows
// to the "Link Pending Calls" tab (created if missing); existing tabs are never touched.
// {"action":"build","dry_run":true} reports the list without writing.
async function build(dryRun: boolean) {
  const { candidates, dbByPhone, token } = await analyse();
  const since = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const recentCalls = await dbGet(`parent_calling_calls?select=phone&created_at=gte.${encodeURIComponent(since)}`);
  const recent = new Set(recentCalls.map((c) => c.phone));
  const queued = new Set(
    (await dbGet("parent_calling_followups?select=phone&status=in.(pending,calling)")).map((f) => f.phone),
  );

  const excluded = { called_last_2_days: 0, followup_queued: 0 };
  const chosen = candidates.filter((p) => {
    if (recent.has(p.phone)) {
      excluded.called_last_2_days++;
      return false;
    }
    if (queued.has(p.phone)) {
      excluded.followup_queued++;
      return false;
    }
    return true;
  });
  const lastResult = (phone: string) => {
    const db = dbByPhone.get(phone);
    return !db ? "never_called" : [db.connectivity_status ?? "unknown", db.outcome_tag].filter(Boolean).join(" · ");
  };
  const byResult: Record<string, number> = {};
  for (const p of chosen) byResult[lastResult(p.phone)] = (byResult[lastResult(p.phone)] ?? 0) + 1;

  const base = `https://sheets.googleapis.com/v4/spreadsheets/${env("LEADS_SHEET_ID")}`;
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const range = (a1: string) => encodeURIComponent(`'${LINK_TAB}'!${a1}`);

  // Rows already in the tab (by id), so a re-run only adds new parents.
  const meta = await (await fetch(`${base}?fields=sheets.properties.title`, { headers: auth })).json();
  const exists = (meta.sheets ?? []).some((x: Row) => x.properties.title === LINK_TAB);
  const existingIds = new Set<string>();
  if (exists) {
    const r = await fetch(`${base}/values/${range("A2:A")}`, { headers: auth });
    const b = await r.json();
    if (!r.ok) throw new Error(`Read ${LINK_TAB}: ${JSON.stringify(b)}`);
    for (const row of b.values ?? []) if (row[0]) existingIds.add(String(row[0]));
  }

  const now = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 19) + "+05:30";
  const rows = chosen
    .map((p) => ({ id: `lp-${p.phone.slice(1)}`, p }))
    .filter(({ id }) => !existingIds.has(id))
    .map(({ id, p }) => [id, now, p.name, `p:${p.phone}`, [...p.tabs].join(", "), lastResult(p.phone), "", "", "", ""]);

  const result = {
    ok: true,
    dry_run: dryRun,
    tab: LINK_TAB,
    tab_existed: exists,
    candidates_before_exclusions: candidates.length,
    excluded,
    final_count: chosen.length,
    already_in_tab: chosen.length - rows.length,
    rows_to_add: rows.length,
    by_last_result: byResult,
    sample: chosen.slice(0, 10).map((p) => ({ name: p.name.split(/\s+/)[0] ?? "", last4: p.phone.slice(-4) })),
  };
  if (dryRun || !rows.length) return result;

  if (!exists) {
    const add = await fetch(`${base}:batchUpdate`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: LINK_TAB } } }] }),
    });
    if (!add.ok) throw new Error(`Create ${LINK_TAB}: ${await add.text()}`);
    const head = await fetch(`${base}/values/${range("A1")}?valueInputOption=RAW`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ values: [LINK_HEADERS] }),
    });
    if (!head.ok) throw new Error(`Header ${LINK_TAB}: ${await head.text()}`);
  }
  const app = await fetch(`${base}/values/${range("A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ values: rows }),
  });
  if (!app.ok) throw new Error(`Write ${LINK_TAB}: ${await app.text()}`);
  return { ...result, rows_added: rows.length };
}

// ---------- TeleCRM ----------

function transcriptLines(t: unknown): string {
  if (!Array.isArray(t)) return "";
  return t
    .map((m: Row) => `${m.role === "user" ? "Parent" : "Aakash"}: ${String(m.en_text ?? "").trim()}`)
    .filter((l) => !l.endsWith(":"))
    .join("\n");
}

// Push past calls (oldest first). {"days": 1, "offset": 0, "limit": 100, "dry_run": true}
// Run it once per range: running it again adds the same calls again.
async function telecrmBackfill(days: number, offset: number, limit: number, dryRun: boolean) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const calls = await dbGet(
    `parent_calling_calls?select=attempt_id,phone,parent_name,created_at,connectivity_status,duration_sec,outcome_tag,callback_time,call_summary,transcript&deleted_at=is.null&created_at=gte.${
      encodeURIComponent(since)
    }&phone=not.is.null&order=created_at.asc`,
  );
  const page = calls.slice(offset, offset + limit);
  const toCrm = (c: Row): CallForCrm => ({
    phone: c.phone,
    name: c.parent_name,
    calledAt: new Date(c.created_at),
    status: c.connectivity_status,
    durationSec: c.duration_sec === null ? null : Math.round(Number(c.duration_sec)),
    outcome: c.outcome_tag,
    callbackTime: c.callback_time,
    linkSent: c.outcome_tag === "hot_link_sent" ? true : null,
    summary: c.call_summary,
    transcript: transcriptLines(c.transcript),
    attemptId: c.attempt_id,
  });
  const base = {
    days,
    total_calls_in_range: calls.length,
    offset,
    this_batch: page.length,
    next_offset: offset + page.length < calls.length ? offset + page.length : null,
  };
  if (dryRun) {
    const sample = page.find((c) => c.connectivity_status === "connected" && c.transcript) ?? page[0];
    return {
      ok: true,
      dry_run: true,
      ...base,
      by_status: page.reduce((a: Row, c) => ((a[c.connectivity_status ?? "unknown"] = (a[c.connectivity_status ?? "unknown"] ?? 0) + 1), a), {}),
      sample_note: sample ? callNote({ ...toCrm(sample), name: null }).slice(0, 1500) : null,
    };
  }
  let pushed = 0;
  const failed: Row[] = [];
  for (const c of page) {
    const r = await pushCallToTelecrm(toCrm(c));
    if (r.pushed) pushed++;
    else failed.push({ last4: String(c.phone).slice(-4), ...r });
  }
  return { ok: true, dry_run: false, ...base, pushed, failed: failed.slice(0, 20), failed_count: failed.length };
}

// WhatsApp: is our Meta app subscribed to the WhatsApp Business Account's events?
// Without that subscription Meta sends no incoming messages to the webhook.
// {"action":"wa_subscription","waba_id":"…","subscribe":true}
async function waSubscription(wabaId: string, subscribe: boolean) {
  const token = env("WHATSAPP_ACCESS_TOKEN");
  if (!token) return { ok: false, reason: "missing WHATSAPP_ACCESS_TOKEN" };
  if (!/^\d+$/.test(wabaId)) return { ok: false, reason: "waba_id must be the numeric WhatsApp Business Account id" };
  const url = `https://graph.facebook.com/v21.0/${wabaId}/subscribed_apps`;
  const get = async () => {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const before = await get();
  let subscribed: unknown = null;
  if (subscribe) {
    const r = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    subscribed = { status: r.status, body: await r.json().catch(() => null) };
  }
  const phone = env("WHATSAPP_PHONE_NUMBER_ID")
    ? await (await fetch(
      `https://graph.facebook.com/v21.0/${env("WHATSAPP_PHONE_NUMBER_ID")}?fields=display_phone_number,verified_name,platform_type,status`,
      { headers: { Authorization: `Bearer ${token}` } },
    )).json().catch(() => null)
    : null;
  return { ok: true, phone_number: phone, before, subscribed, after: subscribe ? await get() : undefined };
}

serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const secret = await rpc("parent_calling_dialer_secret");
    if (!secret || req.headers.get("x-dialer-secret") !== secret) return json({ error: "Unauthorized" }, 401);
    const body = await req.json().catch(() => ({}));
    if (body?.action === "inspect") return json(await inspect());
    if (body?.action === "build") return json(await build(body?.dry_run === true));
    if (body?.action === "telecrm_check") return json(await telecrmCheck(body?.phone));
    if (body?.action === "wa_subscription") {
      return json(await waSubscription(String(body?.waba_id ?? ""), body?.subscribe === true));
    }
    if (body?.action === "telecrm_backfill") {
      return json(
        await telecrmBackfill(
          Number(body?.days) || 1,
          Number(body?.offset) || 0,
          Math.min(Number(body?.limit) || 100, 150),
          body?.dry_run !== false,
        ),
      );
    }
    return json({ error: 'Unknown action. Use "inspect", "build", "telecrm_check" or "telecrm_backfill"' }, 400);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("sheet-tools failed", message);
    return json({ error: message.slice(0, 1500) }, 500);
  }
});

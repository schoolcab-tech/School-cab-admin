// "Talk to an agent" on schoolcab.in/contact: Aakash (Sarvam) calls the parent who has just
// sent an enquiry.
//   GET                       -> { available }  whether the website should offer the call
//   POST { enquiry_id }       -> { status }     calling | already_requested | already_called |
//                                               closed | expired | unavailable | failed
// This endpoint is public. It never takes a phone number, only the id of an enquiry saved in
// the last 30 minutes. website_call_claim() (migration 20261230100000) enforces one call per
// enquiry, one call a day per parent and the daily cap, and keeps the dialer away.
//
// Secrets: the dialer's SARVAM_*, FOLLOWUPS_ENABLED and OPENING_LINE_VAR, and
//   WEBSITE_CALL_ENABLED    "true" turns it on (default off)
//   WEBSITE_CALL_DAILY_CAP  website calls a day in all (default 30)

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const env = (k: string) => (Deno.env.get(k) ?? "").trim();
const isOn = (k: string) => env(k).toLowerCase() === "true";

const ORIGINS = ["https://schoolcab.in", "https://www.schoolcab.in"];
const SARVAM_SECRETS = [
  "SARVAM_API_KEY", "SARVAM_ORG_ID", "SARVAM_WORKSPACE_ID", "SARVAM_APP_ID",
  "SARVAM_APP_VERSION", "SARVAM_CONNECTION_ID", "SARVAM_AGENT_PHONE_NUMBER",
];
// Same test numbers as the daily sweep.
const TEST_PHONES = ["+919060438347", "+919560029986"];

async function rest(path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path.split("?")[0]}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// 10:00–20:30 IST, like the dialer's follow-ups.
function isOpen(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return mins >= 10 * 60 && mins <= 20 * 60 + 30;
}

function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "").replace(/^(?:0091|91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

// First name only, letters only: it is typed by a visitor and spoken by the agent.
function firstName(full: string): string {
  const titles = /^(ca|cs|dr|mr|mrs|ms|miss|er|adv|prof|shri|smt|sri)$/i;
  const words = full.replace(/[^\p{L}\p{M}\s]/gu, " ").trim().split(/\s+/);
  const word = (words.find((w) => !titles.test(w)) ?? "").slice(0, 30);
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

class Refused extends Error {} // Sarvam said no: nobody was rung

async function placeCall(phone: string, vars: Row, opening: string, metadata: Row): Promise<string> {
  const r = await fetch(
    `https://apps.sarvam.ai/api/outbounds/v1/orgs/${env("SARVAM_ORG_ID")}/workspaces/${env("SARVAM_WORKSPACE_ID")}/outbounds`,
    {
      method: "POST",
      headers: { "X-API-Key": env("SARVAM_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({
        app_config: {
          app_id: env("SARVAM_APP_ID"),
          app_version: Number(env("SARVAM_APP_VERSION")),
          connection_config: {
            connection_id: env("SARVAM_CONNECTION_ID"),
            agent_phone_number: env("SARVAM_AGENT_PHONE_NUMBER"),
          },
          agent_variables: vars,
          app_overrides: { initial_bot_message: opening },
        },
        user_config: { user_phone_number: phone },
        webhook_config: {
          url: `${supabaseUrl}/functions/v1/parent-calling-webhook`,
          metadata: { user_phone_number: phone, ...metadata },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  const text = await r.text();
  if (r.status >= 400 && r.status < 500) throw new Refused(`Sarvam ${r.status}: ${text.slice(0, 300)}`);
  if (!r.ok) throw new Error(`Sarvam ${r.status}: ${text.slice(0, 300)}`);
  const attemptId = JSON.parse(text).attempt_id;
  if (!attemptId) throw new Error(`Sarvam: no attempt_id in ${text.slice(0, 200)}`);
  return String(attemptId);
}

async function callNow(enquiryId: string): Promise<string> {
  const [enquiry] = await rest(
    `website_contact_form_response?select=full_name,phone_number&id=eq.${enquiryId}&deleted_at=is.null`,
  );
  if (!enquiry) return "expired";
  const phone = normalizePhone(String(enquiry.phone_number ?? ""));
  const excluded = [...TEST_PHONES, ...env("SWEEP_EXCLUDE_PHONES").split(",").map(normalizePhone)];
  if (!phone || excluded.includes(phone)) return "unavailable";

  // Everything that can fail is read before the claim.
  const [mem] = await rest(
    `parent_calling_memory?select=summary,call_count,last_variables&phone=eq.${encodeURIComponent(phone)}`,
  );
  const spokeBefore = !!String(mem?.summary ?? "").trim();
  const name = firstName(String(enquiry.full_name ?? ""));
  const opening = `Hi${name ? ` ${name} ji` : ""}, Aakash this side from SchoolCab. You just asked for a call on our website about your child's school commute. Is it a good time?`;
  const vars: Row = {
    parent_name: name,
    child_name: String(mem?.last_variables?.child_name ?? ""),
    lead_source: "SchoolCab website",
  };
  // Sent only when the dialer sends them too: Sarvam may refuse variables the agent lacks.
  if (isOn("FOLLOWUPS_ENABLED")) {
    Object.assign(vars, {
      previous_call_summary: String(mem?.summary ?? ""),
      call_count: String(mem?.call_count ?? 0),
      followup_reason: spokeBefore ? "callback_requested" : "",
      is_followup: spokeBefore ? "yes" : "no",
    });
  }
  if (isOn("OPENING_LINE_VAR")) vars.opening_line = opening;

  const claim = await rest("rpc/website_call_claim", {
    p_enquiry: enquiryId,
    p_phone: phone,
    p_daily_cap: Number(env("WEBSITE_CALL_DAILY_CAP") || "30"),
  });
  if (claim === "limit") {
    console.warn("Website calls: daily cap reached");
    return "unavailable";
  }
  if (claim !== "ok") return claim;

  let attemptId: string | null = null;
  let error: string | null = null;
  let placed = true;
  try {
    // source "sunday_sweep": the webhook then treats this as the parent's one call of the day
    // (keeps the notes, books a callback they ask for, adds no same-day retries).
    attemptId = await placeCall(phone, vars, opening, {
      source: "sunday_sweep",
      sweep_flow: "website",
      sweep_kind: "first",
      website_enquiry_id: enquiryId,
      parent_name: name,
    });
  } catch (err) {
    // After a timeout or a 5xx the phone may be ringing, so only a refusal frees the day.
    placed = !(err instanceof Refused);
    error = err instanceof Error ? err.message : String(err);
    console.error("Website call", placed ? "unconfirmed" : "refused", phone.slice(-4), error);
  }
  await rest("rpc/website_call_finish", {
    p_enquiry: enquiryId, p_placed: placed, p_attempt: attemptId, p_error: error,
  }).catch((err) => console.error("Website call result not saved", enquiryId, String(err)));
  return attemptId ? "calling" : "failed";
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin") ?? "";
  const headers: Record<string, string> = { "Content-Type": "application/json", Vary: "Origin" };
  if (ORIGINS.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Headers"] = "content-type";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  }
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (!ORIGINS.includes(origin)) return reply({ error: "forbidden" }, 403);

  const enabled = isOn("WEBSITE_CALL_ENABLED") && SARVAM_SECRETS.every((k) => env(k)) && !isOn("DIALER_DRY_RUN");
  if (req.method === "GET") return reply({ available: enabled && isOpen() });
  if (req.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  if (!enabled) return reply({ status: "unavailable" });
  if (!isOpen()) return reply({ status: "closed" });

  const body = await req.json().catch(() => null);
  const id = String(body?.enquiry_id ?? "");
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return reply({ error: "bad_request" }, 400);
  try {
    return reply({ status: await callNow(id) });
  } catch (err) {
    console.error("Website call failed", id, err instanceof Error ? err.message : String(err));
    return reply({ status: "failed" });
  }
});

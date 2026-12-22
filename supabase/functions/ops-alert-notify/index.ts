import { createClient } from "npm:@supabase/supabase-js@2.49.1";

// Sends live ops alerts to Slack. Called every minute by Supabase Cron
// (job "ops-alert-notify", x-sync-secret header).
//   Level 1: DM to the person the alert is with (route owner or leave cover).
//            Falls back to the escalation channel when they have no Slack account.
//   Level 2: escalation channel, tagging the manager.
//   Level 3: escalation channel, tagging everyone with the management ops role.
// Resolved alerts: the Slack message is edited to show who resolved it and how.
// Secrets: SLACK_BOT_TOKEN, SLACK_ESCALATION_CHANNEL, optional OPS_PANEL_URL.

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const slackToken = Deno.env.get("SLACK_BOT_TOKEN") || "";
const escalationChannel = Deno.env.get("SLACK_ESCALATION_CHANNEL") || "";
const panelUrl = (Deno.env.get("OPS_PANEL_URL") || "").replace(/\/$/, "");
const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

const LEVEL_TEXT: Record<number, string> = { 1: "Level 1", 2: "Level 2 (escalated to manager)", 3: "Level 3 (escalated to management)" };

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function safeEqual(a: string, b: string) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Slack text must not let alert content inject mentions or links.
function esc(value: unknown) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function slack(method: string, body: Row) {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${slackToken}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({ ok: false, error: `http_${response.status}` }));
  if (!data.ok) throw new Error(`Slack ${method}: ${data.error || "failed"}`);
  return data;
}

async function slackGet(method: string, params: Record<string, string>) {
  const url = `https://slack.com/api/${method}?${new URLSearchParams(params)}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${slackToken}` } });
  return await response.json().catch(() => ({ ok: false }));
}

// Slack user id for an ops person: stored one, else looked up by email and saved.
async function slackIdFor(person: Row | undefined): Promise<string | null> {
  if (!person) return null;
  if (person.slack_user_id) return person.slack_user_id;
  if (!person.email) return null;
  const found = await slackGet("users.lookupByEmail", { email: person.email });
  const id = found?.ok ? found.user?.id : null;
  if (id) {
    person.slack_user_id = id;
    await admin.from("ops_people").update({ slack_user_id: id }).eq("id", person.id);
  }
  return id;
}

function describe(alert: Row) {
  const d = alert.details || {};
  const lines = [`*${esc(alert.title)}*`, `${LEVEL_TEXT[alert.level] || `Level ${alert.level}`} · ${esc(alert.rule_name)}`];
  const facts: string[] = [];
  if (d.cab_number) facts.push(`Cab ${esc(d.cab_number)}`);
  if (d.driver_phone) facts.push(`Driver ${esc(d.driver_phone)}`);
  if (d.scheduled_at) {
    facts.push(`Due ${new Date(d.scheduled_at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" })}`);
  }
  if (d.distance_m) facts.push(`${esc(d.distance_m)} m outside`);
  if (d.minutes_silent) facts.push(`Silent ${esc(d.minutes_silent)} min`);
  if (d.parent_phone) facts.push(`Parent ${esc(d.parent_phone)}`);
  if (facts.length) lines.push(facts.join(" · "));
  if (d.latitude != null && d.longitude != null) {
    lines.push(`<https://www.google.com/maps?q=${Number(d.latitude)},${Number(d.longitude)}|Open map>`);
  }
  if (panelUrl) lines.push(`<${panelUrl}/ops/alerts|Acknowledge or resolve in the admin panel>`);
  return lines.join("\n");
}

// Today's alerts (India date), shadow included, posted to the escalation channel.
async function dailySummary() {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const { data, error } = await admin.rpc("ops_alert_report", { p_from: today, p_to: today, p_include_shadow: true });
  if (error) return { ok: false, error: error.message };
  const rows: Row[] = data || [];
  const rules = rows.filter((r) => r.group_kind === "rule");
  const owners = rows.filter((r) => r.group_kind === "owner");
  const total = rules.reduce((n, r) => n + r.total, 0);
  const lines = [`*Ops alerts for ${today}*`];
  if (!total) {
    lines.push("No alerts today.");
  } else {
    const sum = (key: string) => rules.reduce((n, r) => n + (r[key] || 0), 0);
    lines.push(
      `${total} alerts · ${sum("escalated")} escalated · ${sum("reached_management")} reached management · ${sum("still_open")} still open`,
    );
    lines.push("", "*By rule*");
    rules.forEach((r) => lines.push(`• ${esc(r.rule_name)}: ${r.total}`));
    lines.push("", "*By owner* (alerts · escalated · median minutes to acknowledge)");
    owners.forEach((o) =>
      lines.push(`• ${esc(o.owner_name)}: ${o.total} · ${o.escalated} · ${o.median_ack_minutes ?? "not acknowledged"}`)
    );
  }
  if (panelUrl) lines.push("", `<${panelUrl}/ops/reports|Full report>`);
  await slack("chat.postMessage", { channel: escalationChannel, text: lines.join("\n"), unfurl_links: false });
  return { ok: true, summary: true, total };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "Use POST" }, 405);

  const { data: config } = await admin.rpc("ops_sync_config");
  const secret = String(config?.ops_sync_secret || "");
  const header = req.headers.get("x-sync-secret") || "";
  if (!secret || !header || !safeEqual(header, secret)) return reply({ error: "Not allowed" }, 401);
  if (!slackToken || !escalationChannel) {
    return reply({ error: "Set the SLACK_BOT_TOKEN and SLACK_ESCALATION_CHANNEL secrets" }, 500);
  }

  const body = await req.json().catch(() => ({}));
  if (body?.daily_summary) return reply(await dailySummary());

  const { data: alerts, error } = await admin
    .from("ops_alerts")
    .select("*, ops_alert_rules(name)")
    .eq("is_shadow", false)
    .or("and(status.neq.resolved,notified_level.lt.3),and(status.eq.resolved,slack_resolved_at.is.null,slack_ts.not.is.null)")
    .order("id")
    .limit(100);
  if (error) return reply({ error: error.message }, 500);
  if (!alerts?.length) return reply({ ok: true, sent: 0 });

  const { data: peopleRows } = await admin.from("ops_people").select("id, name, email, slack_user_id, ops_role, is_active");
  const people = new Map<string, Row>((peopleRows || []).map((p: Row) => [p.id, p]));
  const management = (peopleRows || []).filter((p: Row) => p.is_active && p.ops_role === "management");

  let sent = 0;
  let updated = 0;
  const failures: string[] = [];

  for (const alert of alerts as Row[]) {
    alert.rule_name = alert.ops_alert_rules?.name || alert.rule_code;
    try {
      if (alert.status === "resolved") {
        const by = alert.resolution === "Cleared by itself" ? "Cleared by itself" : `Resolved: ${esc(alert.resolution)}`;
        await slack("chat.update", {
          channel: alert.slack_channel,
          ts: alert.slack_ts,
          text: `~${esc(alert.title)}~\n:white_check_mark: ${by}`,
        });
        await admin.from("ops_alerts").update({ slack_resolved_at: new Date().toISOString() }).eq("id", alert.id);
        updated++;
        continue;
      }
      if (alert.level <= alert.notified_level) continue;

      let channel = escalationChannel;
      let prefix = "";
      if (alert.level === 1) {
        const target = await slackIdFor(people.get(alert.assignee_id));
        if (target) {
          channel = target; // DM: posting to a user id opens the bot's DM with them.
        } else {
          const name = people.get(alert.assignee_id)?.name || "No owner";
          prefix = `For ${esc(name)} (no Slack account found). `;
        }
      } else if (alert.level === 2) {
        const target = await slackIdFor(people.get(alert.assignee_id));
        prefix = target ? `<@${target}> ` : `For ${esc(people.get(alert.assignee_id)?.name || "the manager")}. `;
      } else {
        const ids = (await Promise.all(management.map((p: Row) => slackIdFor(p)))).filter(Boolean);
        prefix = ids.length ? ids.map((id) => `<@${id}>`).join(" ") + " " : "Management: ";
      }

      let posted: Row;
      try {
        posted = await slack("chat.postMessage", { channel, text: prefix + describe(alert), unfurl_links: false });
      } catch (dmError) {
        // A DM that Slack refuses (for example the app's Messages tab is off) still reaches the channel.
        if (channel === escalationChannel) throw dmError;
        const name = esc(people.get(alert.assignee_id)?.name || "the owner");
        posted = await slack("chat.postMessage", {
          channel: escalationChannel,
          text: `For <@${channel}> (${name}, DM failed). ` + describe(alert),
          unfurl_links: false,
        });
        channel = escalationChannel;
      }
      await admin
        .from("ops_alerts")
        .update({ notified_level: alert.level, slack_channel: posted.channel, slack_ts: posted.ts })
        .eq("id", alert.id);
      await admin.from("ops_alert_events").insert({
        alert_id: alert.id,
        event: "notified",
        level: alert.level,
        assignee_id: alert.assignee_id,
        note: channel === escalationChannel ? "Slack escalation channel" : "Slack DM",
      });
      sent++;
    } catch (e) {
      failures.push(`alert ${alert.id}: ${(e as Error).message}`);
    }
  }

  return reply({ ok: failures.length === 0, sent, updated, failures });
});

import { createClient } from "npm:@supabase/supabase-js@2.49.1";

// Copies people and reporting lines from the Mukman internal portal into ops_people.
// Called every 15 minutes by Supabase Cron (job "ops-reporting-sync", x-sync-secret header),
// or by a master admin from the Ops Team page ("Sync now", with their login token).
// Matching: by Mukman user id once linked, otherwise by email. People who leave the
// portal (or are deactivated there) are marked inactive here; their routes stay assigned
// until master admin moves them.

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-sync-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

async function allowed(req: Request, syncSecret: string | null) {
  const header = req.headers.get("x-sync-secret");
  if (syncSecret && header && header === syncSecret) return true;
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return false;
  const { data } = await admin.auth.getUser(token);
  if (!data?.user) return false;
  const { data: role } = await admin.from("user_roles").select("role").eq("user_id", data.user.id).maybeSingle();
  return ["master_admin", "admin"].includes(String(role?.role || ""));
}

function clean(value: unknown) {
  return String(value ?? "").trim();
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Use POST" }, 405);

  const { data: config, error: configError } = await admin.rpc("ops_sync_config");
  if (configError) return reply({ error: "Sync is not configured" }, 500);
  if (!(await allowed(req, config?.ops_sync_secret ?? null))) return reply({ error: "Not allowed" }, 401);
  if (!config?.mukman_api_url || !config?.mukman_sync_secret) {
    return reply({ error: "Set the mukman_api_url and mukman_sync_secret vault secrets first" }, 500);
  }

  const { data: run } = await admin.from("ops_sync_runs").insert({}).select("id").single();
  const finish = async (fields: Row) => {
    if (run?.id) await admin.from("ops_sync_runs").update({ ...fields, finished_at: new Date().toISOString() }).eq("id", run.id);
  };

  try {
    const response = await fetch(`${String(config.mukman_api_url).replace(/\/$/, "")}/sync/reporting-lines`, {
      headers: { "x-sync-secret": config.mukman_sync_secret },
    });
    if (!response.ok) throw new Error(`Mukman portal answered ${response.status}`);
    const payload = await response.json();
    const portal: Row[] = Array.isArray(payload?.people) ? payload.people : [];

    const { data: existing, error } = await admin.from("ops_people").select("*");
    if (error) throw error;
    const people: Row[] = existing || [];
    const byMukman = new Map(people.filter((p) => p.mukman_user_id).map((p) => [String(p.mukman_user_id), p]));
    const byEmail = new Map(
      people.filter((p) => p.email && !p.mukman_user_id).map((p) => [String(p.email).toLowerCase(), p]),
    );
    const now = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let managersChanged = 0;
    const seen = new Set<string>();

    // Pass 1: people.
    for (const person of portal) {
      const mukmanId = clean(person.id);
      if (!mukmanId) continue;
      seen.add(mukmanId);
      const active = person.active !== false;
      const fields = {
        mukman_user_id: mukmanId,
        name: clean(person.name) || "Unnamed",
        email: clean(person.email) || null,
        phone: clean(person.phone),
        title: clean(person.title),
        slack_user_id: clean(person.slack_id),
        is_active: active,
        synced_at: now,
        updated_at: now,
      };
      const match = byMukman.get(mukmanId) || (fields.email ? byEmail.get(fields.email.toLowerCase()) : undefined);
      if (match) {
        const { error: updateError } = await admin.from("ops_people").update(fields).eq("id", match.id);
        if (updateError) throw updateError;
        Object.assign(match, fields);
        byMukman.set(mukmanId, match);
        updated += 1;
      } else if (active) {
        const { data: inserted, error: insertError } = await admin.from("ops_people").insert(fields).select("*").single();
        if (insertError) throw insertError;
        people.push(inserted);
        byMukman.set(mukmanId, inserted);
        created += 1;
      }
    }

    // People linked to the portal who are no longer there.
    for (const person of people) {
      if (person.mukman_user_id && !seen.has(String(person.mukman_user_id)) && person.is_active) {
        await admin.from("ops_people").update({ is_active: false, updated_at: now }).eq("id", person.id);
        person.is_active = false;
      }
    }

    // Pass 2: reporting lines (one active manager per person: the portal's reports_to).
    for (const person of portal) {
      const self = byMukman.get(clean(person.id));
      if (!self) continue;
      const manager = person.reports_to ? byMukman.get(clean(person.reports_to)) : undefined;
      const managerId = manager && manager.id !== self.id ? manager.id : null;
      if ((self.manager_id || null) === managerId) continue;
      const { error: managerError } = await admin.from("ops_people").update({ manager_id: managerId, updated_at: now }).eq("id", self.id);
      if (managerError) throw managerError;
      await admin.from("ops_reporting_history").insert({
        person_id: self.id,
        old_manager_id: self.manager_id || null,
        new_manager_id: managerId,
        source: "mukman_sync",
      });
      self.manager_id = managerId;
      managersChanged += 1;
    }

    const summary = { ok: true, people_seen: portal.length, people_created: created, people_updated: updated, managers_changed: managersChanged };
    await finish({ ...summary, message: "" });
    return reply(summary);
  } catch (err) {
    const message = err instanceof Error ? err.message : String((err as Row)?.message || err);
    console.error("ops-reporting-sync", message);
    await finish({ ok: false, message: message.slice(0, 500) });
    return reply({ ok: false, error: message }, 500);
  }
});

import { supabase } from "@/integrations/supabase/client";

// The ops tables are newer than the generated Supabase types.
const db = supabase as any;

export type OpsRole = "field_exec" | "senior" | "management";

export const OPS_ROLE_LABEL: Record<OpsRole, string> = {
  field_exec: "Field executive",
  senior: "Senior",
  management: "Management",
};

export type OpsPerson = {
  id: string;
  mukman_user_id: string | null;
  name: string;
  email: string | null;
  phone: string;
  title: string;
  slack_user_id: string;
  ops_role: OpsRole | null;
  manager_id: string | null;
  auth_user_id: string | null;
  is_active: boolean;
  synced_at: string | null;
};

export type OpsSyncRun = {
  id: number;
  started_at: string;
  finished_at: string | null;
  ok: boolean | null;
  people_seen: number;
  people_created: number;
  people_updated: number;
  managers_changed: number;
  message: string;
};

export type OpsDelegation = {
  id: number;
  from_id: string;
  to_id: string;
  start_at: string;
  end_at: string;
  reason: string;
  created_at: string;
};

export type RouteRow = {
  schedule_id: number | null;
  driver_id: number;
  driver_name: string;
  school_id: number;
  school_name: string;
  morning_start_time: string | null;
  evening_start_time: string | null;
  is_active: boolean;
  student_count: number;
  owner_id: string | null;
  owner_since: string | null;
};

export async function getOpsPeople(): Promise<OpsPerson[]> {
  const { data, error } = await db.from("ops_people").select("*").order("name");
  if (error) throw error;
  return data || [];
}

export async function updateOpsRole(id: string, opsRole: OpsRole | null): Promise<void> {
  const { error } = await db
    .from("ops_people")
    .update({ ops_role: opsRole, updated_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw error;
}

export async function getLatestSyncRun(): Promise<OpsSyncRun | null> {
  const { data, error } = await db.from("ops_sync_runs").select("*").order("started_at", { ascending: false }).limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

export async function syncNow(): Promise<{ ok: boolean; error?: string }> {
  const { data, error } = await supabase.functions.invoke("ops-reporting-sync", { body: {} });
  if (error) return { ok: false, error: error.message };
  return data;
}

export async function getDelegations(): Promise<OpsDelegation[]> {
  const { data, error } = await db
    .from("ops_delegations")
    .select("*")
    .gte("end_at", new Date(Date.now() - 30 * 86400000).toISOString())
    .order("start_at", { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function addDelegation(input: { from_id: string; to_id: string; start_at: string; end_at: string; reason: string }) {
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await db.from("ops_delegations").insert({ ...input, created_by: auth.user?.id ?? null });
  if (error) throw error;
}

export async function removeDelegation(id: number) {
  const { error } = await db.from("ops_delegations").delete().eq("id", id);
  if (error) throw error;
}

// Reads every page of a query (Supabase returns at most 1000 rows per request).
async function fetchAll(build: (from: number, to: number) => any): Promise<any[]> {
  const size = 1000;
  const rows: any[] = [];
  for (let from = 0; ; from += size) {
    const { data, error } = await build(from, from + size - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < size) return rows;
  }
}

// A route is one driver at one school. It exists when the driver has students
// on a confirmed monthly booking at that school, or has an auto-trip schedule there.
export async function getRoutes(): Promise<RouteRow[]> {
  const [bookings, schedules, owners] = await Promise.all([
    fetchAll((from, to) =>
      db
        .from("bookings")
        .select("booking_id, driver_id, school_id")
        .eq("status", "confirmed")
        .eq("booking_type", "monthly")
        .order("booking_id")
        .range(from, to)
    ),
    fetchAll((from, to) =>
      db
        .from("driver_trip_schedules")
        .select("schedule_id, driver_id, school_id, morning_start_time, evening_start_time, is_active")
        .order("schedule_id")
        .range(from, to)
    ),
    fetchAll((from, to) =>
      db
        .from("route_ownership")
        .select("id, driver_id, school_id, owner_id, effective_from")
        .is("effective_to", null)
        .order("id")
        .range(from, to)
    ),
  ]);

  type Acc = { driver_id: number; school_id: number; students: number; schedule: any | null };
  const routes = new Map<string, Acc>();
  const touch = (driverId: number | null, schoolId: number | null) => {
    if (!driverId || !schoolId) return null;
    const key = `${driverId}:${schoolId}`;
    let r = routes.get(key);
    if (!r) {
      r = { driver_id: driverId, school_id: schoolId, students: 0, schedule: null };
      routes.set(key, r);
    }
    return r;
  };

  for (const b of bookings) {
    const r = touch(b.driver_id, b.school_id);
    if (r) r.students += 1;
  }
  for (const s of schedules) {
    const r = touch(s.driver_id, s.school_id);
    if (r && (!r.schedule || (s.is_active && !r.schedule.is_active))) r.schedule = s;
  }

  const driverIds = Array.from(new Set(Array.from(routes.values()).map((r) => r.driver_id)));
  const schoolIds = Array.from(new Set(Array.from(routes.values()).map((r) => r.school_id)));
  const names = async (table: string, idCol: string, ids: number[], extra = "") => {
    const out = new Map<number, any>();
    for (let i = 0; i < ids.length; i += 300) {
      const { data, error } = await db.from(table).select(`${idCol}, name${extra}`).in(idCol, ids.slice(i, i + 300));
      if (error) throw error;
      (data || []).forEach((row: any) => out.set(row[idCol], row));
    }
    return out;
  };
  const [driverRows, schoolRows] = await Promise.all([
    names("drivers", "driver_id", driverIds, ", deleted_at"),
    names("schools", "school_id", schoolIds),
  ]);

  const ownerBy = new Map<string, any>(owners.map((o: any) => [`${o.driver_id}:${o.school_id}`, o]));
  return Array.from(routes.values())
    .filter((r) => !driverRows.get(r.driver_id)?.deleted_at)
    .map((r) => {
      const owner = ownerBy.get(`${r.driver_id}:${r.school_id}`);
      return {
        schedule_id: r.schedule?.schedule_id ?? null,
        driver_id: r.driver_id,
        driver_name: driverRows.get(r.driver_id)?.name || `Driver ${r.driver_id}`,
        school_id: r.school_id,
        school_name: schoolRows.get(r.school_id)?.name || `School ${r.school_id}`,
        morning_start_time: r.schedule?.morning_start_time ?? null,
        evening_start_time: r.schedule?.evening_start_time ?? null,
        // Paused only when the route has no students and its schedule is switched off.
        is_active: r.students > 0 || r.schedule?.is_active !== false,
        student_count: r.students,
        owner_id: owner?.owner_id ?? null,
        owner_since: owner?.effective_from ?? null,
      };
    })
    .sort((a, b) => a.school_name.localeCompare(b.school_name) || a.driver_name.localeCompare(b.driver_name));
}

export async function assignRouteOwners(routes: { driver_id: number; school_id: number }[], ownerId: string, note = "") {
  const { data, error } = await db.rpc("assign_route_owners", { p_routes: routes, p_owner_id: ownerId, p_note: note });
  if (error) throw error;
  return Number(data || 0);
}

export async function addOpsPerson(input: { name: string; email: string; phone: string; ops_role: OpsRole }): Promise<string> {
  const { data, error } = await db.rpc("add_ops_person", {
    p_name: input.name,
    p_email: input.email,
    p_phone: input.phone,
    p_ops_role: input.ops_role,
  });
  if (error) throw error;
  return data as string;
}

export async function createOpsLogin(opsPersonId: string, password: string): Promise<void> {
  const { error } = await db.rpc("create_ops_user", { p_ops_person_id: opsPersonId, p_password: password });
  if (error) throw error;
}

export type MyRoute = {
  driver_id: number;
  school_id: number;
  owner_id: string;
  owner_name: string;
  covering: boolean;
  driver_name: string | null;
  driver_phone: string | null;
  cab_number: string | null;
  school_name: string | null;
  morning_start_time: string | null;
  evening_start_time: string | null;
  schedule_active: boolean;
  last_seen_at: string | null;
  latitude: number | null;
  longitude: number | null;
  location_status: string | null;
  trip_session_id: number | null;
  trip_type: string | null;
  trip_status: string | null;
  trip_started_at: string | null;
  picked_up_count: number | null;
  dropped_count: number | null;
  total_students: number | null;
};

export async function getMyRoutes(): Promise<MyRoute[]> {
  const { data, error } = await db.rpc("ops_my_routes");
  if (error) throw error;
  return data || [];
}

export type AlertRuleMode = "off" | "shadow" | "live";

export type OpsAlertRule = {
  code: string;
  name: string;
  description: string;
  mode: AlertRuleMode;
  severity: string;
  escalate_after_checks: number;
  first_level: number;
  auto_resolve: boolean;
  params: Record<string, any>;
  updated_at: string;
};

export type OpsAlert = {
  id: number;
  rule_code: string;
  rule_name: string;
  is_shadow: boolean;
  title: string;
  details: Record<string, any>;
  driver_id: number | null;
  school_id: number | null;
  trip_session_id: number | null;
  owner_id: string | null;
  owner_name: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  level: 1 | 2 | 3;
  status: "open" | "acknowledged" | "resolved";
  checks_seen: number;
  opened_at: string;
  last_seen_at: string;
  escalated_at: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  resolution: string;
};

export type OpsAlertEvent = {
  event: string;
  level: number | null;
  assignee_name: string | null;
  note: string;
  created_at: string;
};

export async function getAlerts(includeResolved = false, days = 7): Promise<OpsAlert[]> {
  const { data, error } = await db.rpc("ops_list_alerts", { p_include_resolved: includeResolved, p_days: days });
  if (error) throw error;
  return data || [];
}

export async function getAlertHistory(alertId: number): Promise<OpsAlertEvent[]> {
  const { data, error } = await db.rpc("ops_alert_history", { p_alert_id: alertId });
  if (error) throw error;
  return data || [];
}

export async function updateAlert(alertId: number, action: "acknowledge" | "resolve", note = ""): Promise<void> {
  const { error } = await db.rpc("ops_update_alert", { p_alert_id: alertId, p_action: action, p_note: note });
  if (error) throw error;
}

export async function getAlertRules(): Promise<OpsAlertRule[]> {
  const { data, error } = await db.from("ops_alert_rules").select("*").order("code");
  if (error) throw error;
  return data || [];
}

export async function updateAlertRule(
  code: string,
  patch: Partial<Pick<OpsAlertRule, "mode" | "escalate_after_checks" | "params">>
): Promise<void> {
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await db
    .from("ops_alert_rules")
    .update({ ...patch, updated_at: new Date().toISOString(), updated_by: auth.user?.id ?? null })
    .eq("code", code);
  if (error) throw error;
}

export type AlertReportRow = {
  group_kind: "owner" | "rule";
  owner_id: string | null;
  owner_name: string | null;
  rule_code: string | null;
  rule_name: string | null;
  total: number;
  still_open: number;
  acknowledged: number;
  escalated: number;
  reached_management: number;
  resolved_by_hand: number;
  cleared_by_itself: number;
  median_ack_minutes: number | null;
  median_open_minutes: number | null;
};

export async function getAlertReport(from: string, to: string, includeShadow: boolean): Promise<AlertReportRow[]> {
  const { data, error } = await db.rpc("ops_alert_report", { p_from: from, p_to: to, p_include_shadow: includeShadow });
  if (error) throw error;
  return data || [];
}

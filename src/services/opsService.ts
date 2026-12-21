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
  schedule_id: number;
  driver_id: number;
  driver_name: string;
  school_id: number;
  school_name: string;
  morning_start_time: string | null;
  evening_start_time: string | null;
  is_active: boolean;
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

export async function getRoutes(): Promise<RouteRow[]> {
  const { data: schedules, error } = await db
    .from("driver_trip_schedules")
    .select("schedule_id, driver_id, school_id, morning_start_time, evening_start_time, is_active, drivers!inner(driver_id, name), schools!inner(school_id, name)")
    .order("school_id");
  if (error) throw error;
  const { data: owners, error: ownerError } = await db
    .from("route_ownership")
    .select("driver_id, school_id, owner_id, effective_from")
    .is("effective_to", null);
  if (ownerError) throw ownerError;
  const ownerBy = new Map<string, any>((owners || []).map((o: any) => [`${o.driver_id}:${o.school_id}`, o]));
  return (schedules || []).map((s: any) => {
    const owner = ownerBy.get(`${s.driver_id}:${s.school_id}`);
    return {
      schedule_id: s.schedule_id,
      driver_id: s.driver_id,
      driver_name: s.drivers?.name || `Driver ${s.driver_id}`,
      school_id: s.school_id,
      school_name: s.schools?.name || `School ${s.school_id}`,
      morning_start_time: s.morning_start_time,
      evening_start_time: s.evening_start_time,
      is_active: s.is_active !== false,
      owner_id: owner?.owner_id ?? null,
      owner_since: owner?.effective_from ?? null,
    };
  });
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

import { supabase } from "@/integrations/supabase/client";

// The auto trip tables are newer than the generated Supabase types.
const db = supabase as any;

export type AutoTripMode = "off" | "trial" | "live";

export type AutoTripSettings = {
  school_id: number;
  mode: AutoTripMode;
  run_days: number[];
  holidays: string[];
  morning_arm_minutes: number;
  morning_notify_lead_minutes: number;
  evening_window_minutes: number;
  school_radius_m: number;
  school_dwell_seconds: number;
  undropped_alert_minutes: number;
  timeout_minutes: number;
  updated_at?: string;
};

export const DEFAULT_AUTO_TRIP_SETTINGS: Omit<AutoTripSettings, "school_id"> = {
  mode: "trial",
  run_days: [1, 2, 3, 4, 5, 6],
  holidays: [],
  morning_arm_minutes: 90,
  morning_notify_lead_minutes: 15,
  evening_window_minutes: 5,
  school_radius_m: 150,
  school_dwell_seconds: 180,
  undropped_alert_minutes: 120,
  timeout_minutes: 180,
};

export type AutoTripRun = {
  run_id: number;
  run_date: string;
  driver_id: number;
  school_id: number;
  leg: "morning" | "evening";
  driver_trip_id: number | null;
  trip_name: string | null;
  chain_pos: number;
  scheduled_at: string | null;
  status: "tracking" | "started" | "manual" | "completed" | "skipped";
  is_trial: boolean;
  trip_session_id: number | null;
  tracking_since: string | null;
  started_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  flags: string[];
};

export type AutoTripEvent = {
  event_id: number;
  created_at: string;
  vehicle_id: number | null;
  driver_id: number | null;
  school_id: number | null;
  run_id: number | null;
  trip_session_id: number | null;
  event_type: string;
  is_trial: boolean;
  message: string | null;
  detail: Record<string, unknown>;
};

export type DriverTripTime = {
  driver_trip_id: number;
  driver_id: number;
  school_id: number;
  trip_name: string;
  trip_order: number;
  service_shift: "morning" | "evening" | null;
  scheduled_time: string | null;
  driver_name: string;
  cab_number: string | null;
};

export type DriverLabel = { driver_id: number; name: string; cab_number: string | null };

export function kolkataToday() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

export async function getAutoTripSettings(): Promise<AutoTripSettings[]> {
  const { data, error } = await db.from("auto_trip_settings").select("*");
  if (error) throw error;
  return data ?? [];
}

export async function saveAutoTripSettings(settings: AutoTripSettings) {
  const { error } = await db
    .from("auto_trip_settings")
    .upsert({ ...settings, updated_at: new Date().toISOString() }, { onConflict: "school_id" });
  if (error) throw error;
}

export async function getAutoTripRuns(date: string): Promise<AutoTripRun[]> {
  const { data, error } = await db
    .from("auto_trip_runs")
    .select("*")
    .eq("run_date", date)
    .order("driver_id", { ascending: true })
    .order("leg", { ascending: false })
    .order("chain_pos", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function getAutoTripEvents(options: {
  date: string;
  driverId?: number | null;
  includeIgnition?: boolean;
  limit?: number;
}): Promise<AutoTripEvent[]> {
  let query = db
    .from("auto_trip_events")
    .select("*")
    .eq("event_date", options.date)
    .order("created_at", { ascending: false })
    .limit(options.limit ?? 300);
  if (options.driverId != null) query = query.eq("driver_id", options.driverId);
  if (!options.includeIgnition) query = query.not("event_type", "in", "(ignition_on,ignition_off)");
  const { data, error } = await query;
  if (error) throw error;
  return data ?? [];
}

export type AutoTripSchool = { school_id: number; name: string };

// All schools, unpaginated (the shared getSchools() pages 10 at a time and returns an object).
export async function getAutoTripSchools(): Promise<AutoTripSchool[]> {
  const { data, error } = await db
    .from("schools")
    .select("school_id, name")
    .is("deleted_at", null)
    .order("name", { ascending: true });
  if (error) throw error;
  return (data ?? []) as AutoTripSchool[];
}

export async function getDriverLabels(): Promise<DriverLabel[]> {
  const { data, error } = await supabase.from("drivers").select("driver_id, name, cab_number");
  if (error) throw error;
  return (data ?? []) as DriverLabel[];
}

export async function getDriverTripTimes(schoolId: number): Promise<DriverTripTime[]> {
  const { data, error } = await db
    .from("driver_trips")
    .select("driver_trip_id, driver_id, school_id, trip_name, trip_order, service_shift, scheduled_time, drivers(name, cab_number)")
    .eq("school_id", schoolId)
    .eq("is_active", true)
    .order("driver_id", { ascending: true })
    .order("trip_order", { ascending: true });
  if (error) throw error;
  return (data ?? []).map((row: any) => ({
    ...row,
    driver_name: row.drivers?.name ?? `Driver ${row.driver_id}`,
    cab_number: row.drivers?.cab_number ?? null,
  }));
}

export async function setDriverTripTime(driverTripId: number, time: string | null) {
  const { error } = await db
    .from("driver_trips")
    .update({ scheduled_time: time && time.trim() ? time : null })
    .eq("driver_trip_id", driverTripId);
  if (error) throw error;
}

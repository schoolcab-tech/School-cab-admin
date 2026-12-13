import { supabase } from "@/integrations/supabase/client";

// The geofence tables are newer than the generated Supabase types.
const db = supabase as any;

export type TripGeofence = {
  geofence_id: number;
  name: string;
  center_latitude: number;
  center_longitude: number;
  radius_m: number;
  school_id: number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type TripGeofenceInput = {
  name: string;
  center_latitude: number;
  center_longitude: number;
  radius_m: number;
  school_id: number | null;
  is_active: boolean;
};

export type TripGeofenceAlert = {
  alert_id: number;
  geofence_id: number | null;
  geofence_name: string;
  radius_m: number;
  trip_session_id: number;
  trip_type: string | null;
  school_id: number | null;
  driver_id: number;
  driver_name: string | null;
  cab_number: string | null;
  latitude: number;
  longitude: number;
  distance_m: number;
  event_type: string;
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
};

export const GEOFENCE_RADIUS_MIN_M = 50;
export const GEOFENCE_RADIUS_MAX_M = 100000;

const toFence = (row: any): TripGeofence => ({
  ...row,
  center_latitude: Number(row.center_latitude),
  center_longitude: Number(row.center_longitude),
  radius_m: Number(row.radius_m),
});

const toAlert = (row: any): TripGeofenceAlert => ({
  ...row,
  latitude: Number(row.latitude),
  longitude: Number(row.longitude),
  distance_m: Number(row.distance_m),
  radius_m: Number(row.radius_m),
});

export type GeofenceSchool = {
  school_id: number;
  name: string;
  latitude: number | null;
  longitude: number | null;
};

/** Lightweight school list for the geofence editor (id, name, location). */
export async function getGeofenceSchools(): Promise<GeofenceSchool[]> {
  const { data, error } = await db
    .from("schools")
    .select("school_id, name, latitude, longitude")
    .is("deleted_at", null)
    .order("name", { ascending: true });
  if (error) throw error;
  return (data || []).map((row: any) => ({
    school_id: Number(row.school_id),
    name: row.name || `School #${row.school_id}`,
    latitude: row.latitude != null ? Number(row.latitude) : null,
    longitude: row.longitude != null ? Number(row.longitude) : null,
  }));
}

export async function getGeofences(): Promise<TripGeofence[]> {
  const { data, error } = await db
    .from("trip_geofences")
    .select("*")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data || []).map(toFence);
}

export async function saveGeofence(
  input: TripGeofenceInput,
  geofenceId?: number
): Promise<TripGeofence> {
  const payload = {
    name: input.name.trim(),
    center_latitude: input.center_latitude,
    center_longitude: input.center_longitude,
    radius_m: Math.round(input.radius_m),
    school_id: input.school_id,
    is_active: input.is_active,
  };
  const query = geofenceId
    ? db.from("trip_geofences").update(payload).eq("geofence_id", geofenceId)
    : db.from("trip_geofences").insert(payload);
  const { data, error } = await query.select("*").single();
  if (error) throw error;
  return toFence(data);
}

export async function setGeofenceActive(geofenceId: number, isActive: boolean): Promise<void> {
  const { error } = await db
    .from("trip_geofences")
    .update({ is_active: isActive })
    .eq("geofence_id", geofenceId);
  if (error) throw error;
}

export async function deleteGeofence(geofenceId: number): Promise<void> {
  const { error } = await db.from("trip_geofences").delete().eq("geofence_id", geofenceId);
  if (error) throw error;
}

export async function getGeofenceAlerts(opts?: {
  openOnly?: boolean;
  limit?: number;
}): Promise<TripGeofenceAlert[]> {
  let query = db
    .from("trip_geofence_alerts")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(opts?.limit ?? 100);
  if (opts?.openOnly) query = query.is("acknowledged_at", null);
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(toAlert);
}

export async function acknowledgeGeofenceAlerts(alertIds: number[]): Promise<void> {
  if (alertIds.length === 0) return;
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await db
    .from("trip_geofence_alerts")
    .update({ acknowledged_at: new Date().toISOString(), acknowledged_by: auth?.user?.id ?? null })
    .in("alert_id", alertIds)
    .is("acknowledged_at", null);
  if (error) throw error;
}

/**
 * Listen for new geofence alerts. Returns an unsubscribe function.
 * If realtime is unavailable this simply never fires; callers also poll.
 */
export function subscribeToGeofenceAlerts(
  onAlert: (alert: TripGeofenceAlert) => void
): () => void {
  const channel = supabase
    .channel(`trip-geofence-alerts-${Math.random().toString(36).slice(2)}`)
    .on(
      "postgres_changes" as any,
      { event: "INSERT", schema: "public", table: "trip_geofence_alerts" },
      (payload: any) => {
        if (payload?.new) onAlert(toAlert(payload.new));
      }
    )
    .subscribe();
  return () => {
    supabase.removeChannel(channel);
  };
}

export function googleMapsLink(lat: number, lng: number): string {
  return `https://www.google.com/maps?q=${lat},${lng}`;
}

export function formatDistance(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

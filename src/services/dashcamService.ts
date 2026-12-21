import { supabase } from "@/integrations/supabase/client";

export type DashcamFix = {
  deviceId: string;
  objectName: string;
  lat: number;
  lng: number;
  speed: number;
  orientation: number;
  address: string;
  acc: boolean;
  power: boolean;
  gps: boolean;
  hasFix: boolean;
  vehicleStatus: string;
  serverTime: string;
  deviceTime: string;
  alarm: string | null;
  alarmTime: string | null;
  alarmLevel: number | null;
  externalVolt: number | null;
  satCount: number | null;
  odometer: number | null;
  todayDistance: number | null;
};

type LiveRow = {
  deviceId?: string;
  objectName?: string;
  lat?: number;
  lng?: number;
  speed?: number;
  orientation?: number;
  address?: string;
  acc?: boolean;
  power?: boolean;
  gps?: boolean;
  hasFix?: boolean;
  vehicleStatus?: string;
  serverTime?: string;
  deviceTime?: string;
  alarm?: string;
  externalVolt?: number;
  satCount?: number;
  odometer?: number;
  cumulativeDistance?: number;
  todayDistance?: number;
  aiData?: {
    alarmName?: string;
    alarmTime?: string;
    alarmLevel?: number;
  };
};

const STATUS_LABELS: Record<string, string> = {
  m: "Moving",
  s: "Stopped",
  i: "Idle",
  o: "Offline",
  p: "Parked",
};

export function dashcamStatusLabel(code: string) {
  return STATUS_LABELS[code] ?? code;
}

export function humanizeAlarm(code: string) {
  const spaced = code.replace(/([a-z])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export type DashcamCab = {
  driverId: number;
  name: string;
  cabNumber: string;
  imei: string;
  provider: string;
  schoolId: number | null;
  lat: number | null;
  lng: number | null;
  speed: number | null;
  heading: number | null;
  lastSeenAt: string | null;
};

export async function listDashcamCabs(): Promise<DashcamCab[]> {
  const db = supabase as any;
  const { data, error } = await db
    .from("vehicles")
    .select(
      "cab_number, dashcam_imei, tracking_provider, driver_id, drivers!vehicles_driver_id_fkey(name, schools_serving, deleted_at)"
    )
    .eq("tracking_source", "dashcam")
    .not("dashcam_imei", "is", null)
    .not("driver_id", "is", null)
    .is("deleted_at", null);
  if (error) throw error;
  const rows = (data || []).filter((row: any) => {
    const driver = Array.isArray(row.drivers) ? row.drivers[0] : row.drivers;
    return driver && !driver.deleted_at;
  });
  const ids = rows.map((row: any) => row.driver_id);
  const locations = ids.length
    ? (
        await supabase
          .from("driver_locations")
          .select("driver_id, latitude, longitude, speed, heading, last_seen_at")
          .in("driver_id", ids)
      ).data || []
    : [];
  const locationById = new Map(locations.map((row) => [row.driver_id, row]));
  return rows.map((row: any) => {
    const driver = Array.isArray(row.drivers) ? row.drivers[0] : row.drivers;
    const location = locationById.get(row.driver_id);
    const schools = Array.isArray(driver?.schools_serving) ? driver.schools_serving.map(Number) : [];
    return {
      driverId: row.driver_id,
      name: driver?.name || row.cab_number,
      cabNumber: row.cab_number,
      imei: row.dashcam_imei || "",
      provider: row.tracking_provider || "traqcare",
      schoolId: schools[0] ?? null,
      lat: location?.latitude ?? null,
      lng: location?.longitude ?? null,
      speed: location?.speed ?? null,
      heading: location?.heading ?? null,
      lastSeenAt: location?.last_seen_at ?? null,
    };
  });
}

export async function getVehicleDashcamPlayerUrl(
  driverId: number,
  schoolId: number
): Promise<{ url: string; audio: boolean }> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error("Sign in required");
  const response = await fetch(
    `/api/traqcare/vehicle-player?driverId=${driverId}&schoolId=${schoolId}`,
    { headers: { Authorization: `Bearer ${session.access_token}` } }
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.url) {
    throw new Error(body.error || body.message || "Dashcam stream failed");
  }
  return { url: body.url as string, audio: body.audio === true };
}

export async function getDashcamPlayerUrl(): Promise<string> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) {
    throw new Error("Sign in required");
  }

  const response = await fetch("/api/traqcare/player", {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  const raw = await response.text();
  let body: { url?: string; error?: string; message?: string };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Error("Dashcam player returned a page instead of a stream link");
  }
  if (!response.ok || !body.url) {
    throw new Error(body.error || body.message || "Dashcam stream failed");
  }
  return body.url;
}

export async function getDashcamLive(): Promise<DashcamFix> {
  const response = await fetch("/api/traqcare/live");
  const raw = await response.text();
  let body: {
    trackingData?: LiveRow[];
    message?: string;
    error?: string;
  };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Error("Dashcam feed returned a page instead of tracking data");
  }
  if (!response.ok) {
    throw new Error(body.message || body.error || "Dashcam feed failed");
  }
  const row = body.trackingData?.[0];
  if (!row || row.lat == null || row.lng == null) {
    throw new Error("Dashcam has not reported a position");
  }
  return {
    deviceId: row.deviceId ?? "",
    objectName: row.objectName || "Dashcam",
    lat: row.lat,
    lng: row.lng,
    speed: row.speed ?? 0,
    orientation: row.orientation ?? 0,
    address: row.address || "Address not available",
    acc: Boolean(row.acc),
    power: Boolean(row.power),
    gps: row.gps ?? true,
    hasFix: row.hasFix ?? true,
    vehicleStatus: row.vehicleStatus || "",
    serverTime: row.serverTime || "",
    deviceTime: row.deviceTime || "",
    alarm: row.aiData?.alarmName || row.alarm || null,
    alarmTime: row.aiData?.alarmTime || null,
    alarmLevel: row.aiData?.alarmLevel ?? null,
    externalVolt: row.externalVolt ?? null,
    satCount: row.satCount ?? null,
    odometer: row.odometer ?? row.cumulativeDistance ?? null,
    todayDistance: row.todayDistance ?? null,
  };
}

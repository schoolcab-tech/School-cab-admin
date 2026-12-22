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

// The camera's warnings, worded so a warning is not read as an accident.
const ALARM_LABELS: Record<string, string> = {
  pedestrianCollision: "Pedestrian too close",
  forwardCollision: "Forward collision warning",
  followingTooClose: "Following too closely",
  laneDeviation: "Left the lane",
  driverAbnormal: "Driver behaviour warning",
  fatigueDriving: "Driver looks tired",
};

export function humanizeAlarm(code: string) {
  if (ALARM_LABELS[code]) return ALARM_LABELS[code];
  const spaced = code.replace(/([a-z])([A-Z])/g, "$1 $2");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export type EngineState = "on" | "off" | "unknown";
export type MotionState = "moving" | "idle" | "stopped";

export type DashcamStatus = {
  imei: string;
  /** false: TraqCare does not know this IMEI. null: could not be checked. */
  onAccount: boolean | null;
  online: boolean;
  engine: EngineState;
  motion: MotionState | null;
  motionSince: string | null;
  speed: number | null;
  voltage: number | null;
  power: boolean | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  totalKm: number | null;
  channels: number | null;
  subscription: string | null;
  lastUpdate: string | null;
};

export type DashcamCab = {
  driverId: number;
  name: string;
  cabNumber: string;
  imei: string;
  provider: string;
  schoolId: number | null;
  schoolName: string | null;
  status: DashcamStatus | null;
  /** Why this cab has no status, in words for the admin. */
  statusError: string | null;
};

export type DashcamFleet = {
  cabs: DashcamCab[];
  /** Set when the cab list loaded but no live state could be read. */
  statusError: string | null;
};

export type DashcamPlayerSession = { url: string; expiresAt: string | null; audio?: boolean };

export type DashcamToday = {
  distanceKm: number;
  maxSpeed: number;
  firstEngineOn: string | null;
  track: [number, number][];
};

export type DashcamAlert = {
  id: string;
  time: string;
  type: string | null;
  category: string | null;
  level: number | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  speed: number | null;
  evidence: string[];
};

export type DashcamRecording = { fileName: string; url: string; uploadedAt: string };

export type DashcamFile = {
  fileId: string;
  channel: number;
  startTime: string;
  endTime: string;
  durationSeconds: number;
  sizeBytes: number;
  resourceType: string;
  alarmFlags: string;
};

export type TimeRange = { from: string; to: string };
type CabRef = Pick<DashcamCab, "driverId" | "schoolId">;

const REQUEST_TIMEOUT_MS = 20 * 1000;
/** The camera itself can take 20 seconds to list its files. */
const SLOW_REQUEST_TIMEOUT_MS = 32 * 1000;

/** Calls one of our TraqCare endpoints. Never cached; every failure has a readable message. */
async function traqcareRequest<T>(
  path: string,
  { params = {}, body, timeout = REQUEST_TIMEOUT_MS }: {
    params?: Record<string, string | number | null | undefined>;
    body?: Record<string, unknown>;
    timeout?: number;
  } = {}
): Promise<T> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session?.access_token) throw new Error("Your sign-in has expired. Sign in again.");

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined) query.set(key, String(value));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`/api/traqcare/${path}?${query}`, {
      method: body ? "POST" : "GET",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const answer = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(
        answer?.error ||
          (response.status === 504
            ? "TraqCare took too long to answer. Try again in a minute."
            : "The dashcam service is not available right now. Try again in a minute.")
      );
    }
    if (!answer) throw new Error("The dashcam service sent an answer we could not read. Reload the page.");
    return answer as T;
  } catch (error) {
    if (controller.signal.aborted) throw new Error("This took too long. Try again in a minute.");
    if (error instanceof TypeError) {
      throw new Error("Could not reach the server. Check your internet connection.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function dashcamAction<T>(
  action: string,
  cab: CabRef,
  params: Record<string, string | number | null | undefined> = {},
  timeout?: number
) {
  return traqcareRequest<T>("dashcam", {
    params: { action, driverId: cab.driverId, schoolId: cab.schoolId, ...params },
    timeout,
  });
}

function dashcamCommand<T>(action: string, cab: CabRef, body: Record<string, unknown>) {
  return traqcareRequest<T>("dashcam", {
    params: { action },
    body: { driverId: cab.driverId, schoolId: cab.schoolId, ...body },
    timeout: SLOW_REQUEST_TIMEOUT_MS,
  });
}

async function listDashcamVehicles() {
  const db = supabase as any;
  const { data, error } = await db
    .from("vehicles")
    .select(
      "cab_number, dashcam_imei, tracking_provider, driver_id, drivers!vehicles_driver_id_fkey(name, schools_serving, deleted_at)"
    )
    .eq("tracking_source", "dashcam")
    .not("dashcam_imei", "is", null)
    .not("driver_id", "is", null)
    .is("deleted_at", null)
    .order("cab_number");
  if (error) throw new Error("The cab list could not be loaded. Try again in a minute.");
  const rows = (data || [])
    .map((row: any) => ({ ...row, driver: Array.isArray(row.drivers) ? row.drivers[0] : row.drivers }))
    .filter((row: any) => row.driver && !row.driver.deleted_at)
    .map((row: any) => ({
      ...row,
      schoolId: Array.isArray(row.driver.schools_serving) ? Number(row.driver.schools_serving[0]) || null : null,
    }));

  const schoolIds = [...new Set(rows.map((row: any) => row.schoolId).filter(Boolean))];
  const { data: schools } = schoolIds.length
    ? await db.from("schools").select("school_id, name").in("school_id", schoolIds)
    : { data: [] };
  const schoolNames = new Map<number, string>(
    (schools || []).map((school: any) => [Number(school.school_id), school.name])
  );
  return rows.map((row: any) => ({
    driverId: Number(row.driver_id),
    name: row.driver.name || row.cab_number,
    cabNumber: row.cab_number || "No cab number",
    imei: row.dashcam_imei || "",
    provider: row.tracking_provider || "traqcare",
    schoolId: row.schoolId,
    schoolName: schoolNames.get(row.schoolId) ?? null,
  }));
}

/** Every dashcam cab with its live state. A TraqCare failure still returns the cabs. */
export async function getDashcamFleet(): Promise<DashcamFleet> {
  type FleetAnswer = { cabs: { driverId: number; status: DashcamStatus | null; error: string | null }[] };
  const [vehicles, live] = await Promise.all([
    listDashcamVehicles(),
    traqcareRequest<FleetAnswer>("dashcam", { params: { action: "fleet" } }).catch((error: Error) => error),
  ]);
  const failure = live instanceof Error ? live.message : null;
  const byDriver = new Map(live instanceof Error ? [] : live.cabs.map((cab) => [Number(cab.driverId), cab]));
  return {
    statusError: failure,
    cabs: vehicles.map((cab: any) => {
      const found = byDriver.get(cab.driverId);
      return {
        ...cab,
        status: found?.status ?? null,
        statusError: found?.error ?? failure ?? (found ? null : "No live state was returned for this cab"),
      };
    }),
  };
}

export const getDashcamStatus = (cab: CabRef) => dashcamAction<DashcamStatus>("status", cab);

export const getDashcamToday = (cab: CabRef) =>
  dashcamAction<DashcamToday>("today", cab, {}, SLOW_REQUEST_TIMEOUT_MS);

export const getDashcamAlerts = (cab: CabRef, range: TimeRange) =>
  dashcamAction<{ count: number; alerts: DashcamAlert[] }>("alerts", cab, range, SLOW_REQUEST_TIMEOUT_MS);

export const getDashcamRecordings = (cab: CabRef) =>
  dashcamAction<{ recordings: DashcamRecording[] }>("recordings", cab).then((answer) => answer.recordings);

export const getDashcamFiles = (cab: CabRef, range: TimeRange) =>
  dashcamAction<{ files: DashcamFile[] }>("files", cab, range, SLOW_REQUEST_TIMEOUT_MS).then(
    (answer) => answer.files
  );

export const getDashcamHistoryPlayer = (cab: CabRef, range: TimeRange) =>
  dashcamAction<DashcamPlayerSession>("history", cab, range);

export const copyDashcamFileToCloud = (cab: CabRef, fileId: string) =>
  dashcamCommand<{ status: string }>("upload", cab, { fileId });

export const stopDashcamStream = (cab: CabRef, mode: "live" | "playback") =>
  dashcamCommand<{ stopped: boolean }>("stop", cab, { mode });

/** A new live player link. Always ask for a fresh one; links expire. */
export async function getVehicleDashcamPlayerUrl(cab: CabRef): Promise<DashcamPlayerSession> {
  if (cab.schoolId == null) {
    throw new Error("This cab has no school, so its camera cannot be opened. Add a school to the driver first.");
  }
  const session = await traqcareRequest<DashcamPlayerSession>("vehicle-player", {
    params: { driverId: cab.driverId, schoolId: cab.schoolId },
  });
  if (!session.url) throw new Error("TraqCare did not return a player link. Try again in a minute.");
  return session;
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

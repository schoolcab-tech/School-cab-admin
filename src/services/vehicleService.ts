import { supabase } from "@/integrations/supabase/client";

const db = supabase as any;

export type Vehicle = {
  vehicle_id: number;
  driver_id: number | null;
  cab_number: string;
  vehicle_type: string;
  cab_capacity: number;
  license_number: string | null;
  driver_name: string;
  phone: string | null;
  is_verified: boolean;
  schools_serving: number[];
  latitude: number | null;
  longitude: number | null;
  status: string | null;
  last_seen_at: string | null;
  battery_level: number | null;
  is_tracking_enabled: boolean;
  tracking_source: "phone" | "dashcam";
  tracking_provider: string | null;
  dashcam_imei: string | null;
  parent_dashcam_enabled: boolean;
  parent_dashcam_audio: boolean;
  is_live: boolean;
};

export type DriverChoice = {
  driver_id: number;
  name: string | null;
  phone: string | null;
  cab_number: string;
  vehicle_id: number | null;
  vehicle_cab: string | null;
};

export type VehicleInput = {
  cab_number: string;
  vehicle_type: string;
  cab_capacity: number;
  tracking_source: "phone" | "dashcam";
  tracking_provider: string | null;
  dashcam_imei: string | null;
  parent_dashcam_enabled: boolean;
  parent_dashcam_audio: boolean;
  driver_id: number | null;
};

const INACTIVITY_THRESHOLD_MIN = 5;

function one<T>(value: T | T[] | null | undefined): T | null {
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/**
 * Fleet vehicles. Each row is a cab. The assigned driver, when there is one,
 * supplies the live location. Unassigned cabs are omitted unless requested,
 * so the live map keeps one pin per driver.
 */
export async function getAllVehicles(opts?: {
  schoolId?: number;
  driverIds?: number[];
  includeUnassigned?: boolean;
}): Promise<Vehicle[]> {
  if (opts?.driverIds != null && opts.driverIds.length === 0) {
    return [];
  }

  let vehiclesQuery = db
    .from("vehicles")
    .select(
      "vehicle_id, cab_number, vehicle_type, cab_capacity, tracking_source, tracking_provider, dashcam_imei, parent_dashcam_enabled, parent_dashcam_audio, driver_id, drivers!vehicles_driver_id_fkey(driver_id, name, phone, license_number, is_verified, schools_serving, deleted_at)"
    )
    .is("deleted_at", null)
    .order("cab_number", { ascending: true });

  if (opts?.driverIds != null) {
    vehiclesQuery = vehiclesQuery.in("driver_id", opts.driverIds);
  } else if (!opts?.includeUnassigned) {
    vehiclesQuery = vehiclesQuery.not("driver_id", "is", null);
  }

  const { data: vehicles, error } = await vehiclesQuery;
  if (error) throw error;

  const rows = (vehicles || []).map((row: any) => {
    const driver = one<any>(row.drivers);
    const activeDriver = driver && !driver.deleted_at ? driver : null;
    return { row, activeDriver };
  }).filter(({ activeDriver }: { activeDriver: any }) => {
    if (opts?.driverIds != null) return !!activeDriver;
    if (!opts?.includeUnassigned && !activeDriver) return false;
    if (opts?.schoolId == null) return true;
    return (
      Array.isArray(activeDriver?.schools_serving) &&
      activeDriver.schools_serving.map(Number).includes(opts.schoolId)
    );
  });

  if (rows.length === 0) return [];

  const driverIds = rows
    .map(({ activeDriver }: { activeDriver: any }) => activeDriver?.driver_id)
    .filter((id: number | null) => id != null);

  const locByDriver = new Map<number, any>();
  if (driverIds.length > 0) {
    const { data: locations } = await db
      .from("driver_locations")
      .select("driver_id, latitude, longitude, status, last_seen_at, battery_level, is_tracking_enabled")
      .in("driver_id", driverIds);
    for (const loc of locations || []) locByDriver.set(loc.driver_id, loc);
  }

  return rows.map(({ row, activeDriver }: { row: any; activeDriver: any }): Vehicle => {
    const loc = activeDriver ? locByDriver.get(activeDriver.driver_id) : null;
    const lastSeen: string | null = loc?.last_seen_at || null;
    const status: string | null = loc?.status || null;
    const trackingEnabled = loc?.is_tracking_enabled !== false;

    let isLive = false;
    if (lastSeen && trackingEnabled) {
      const minutesSince = (Date.now() - new Date(lastSeen).getTime()) / 60000;
      isLive =
        minutesSince <= INACTIVITY_THRESHOLD_MIN &&
        (status === "online" || status === "on_trip");
    }

    return {
      vehicle_id: row.vehicle_id,
      driver_id: activeDriver?.driver_id ?? null,
      cab_number: row.cab_number || "",
      vehicle_type: row.vehicle_type || "",
      cab_capacity: row.cab_capacity || 0,
      license_number: activeDriver?.license_number || null,
      driver_name: activeDriver?.name || "Unassigned",
      phone: activeDriver?.phone || null,
      is_verified: !!activeDriver?.is_verified,
      schools_serving: Array.isArray(activeDriver?.schools_serving)
        ? activeDriver.schools_serving.map(Number)
        : [],
      latitude: loc?.latitude != null ? Number(loc.latitude) : null,
      longitude: loc?.longitude != null ? Number(loc.longitude) : null,
      status,
      last_seen_at: lastSeen,
      battery_level: loc?.battery_level != null ? Number(loc.battery_level) : null,
      is_tracking_enabled: trackingEnabled,
      tracking_source: row.tracking_source === "dashcam" ? "dashcam" : "phone",
      tracking_provider: row.tracking_provider || null,
      dashcam_imei: row.dashcam_imei || null,
      parent_dashcam_enabled: row.parent_dashcam_enabled === true,
      parent_dashcam_audio: row.parent_dashcam_audio === true,
      is_live: isLive,
    };
  });
}

export async function getAssignedTrackingSource(driverId: number): Promise<"phone" | "dashcam"> {
  const { data: vehicle, error } = await db
    .from("vehicles")
    .select("tracking_source")
    .eq("driver_id", driverId)
    .is("deleted_at", null)
    .maybeSingle();
  if (!error && vehicle?.tracking_source) {
    return vehicle.tracking_source === "dashcam" ? "dashcam" : "phone";
  }
  const { data: driver } = await db
    .from("drivers")
    .select("tracking_source")
    .eq("driver_id", driverId)
    .maybeSingle();
  return driver?.tracking_source === "dashcam" ? "dashcam" : "phone";
}

export async function getVehicle(vehicleId: number): Promise<Vehicle | null> {
  const rows = await getAllVehicles({ includeUnassigned: true });
  return rows.find((vehicle) => vehicle.vehicle_id === vehicleId) ?? null;
}

export async function getVehicleForDriver(driverId: number) {
  const { data, error } = await db
    .from("vehicles")
    .select("vehicle_id, cab_number, tracking_source, tracking_provider, dashcam_imei")
    .eq("driver_id", driverId)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) return null;
  return data as {
    vehicle_id: number;
    cab_number: string;
    tracking_source: string;
    tracking_provider: string | null;
    dashcam_imei: string | null;
  } | null;
}

export async function listDriverChoices(): Promise<DriverChoice[]> {
  const [{ data: drivers, error: driversError }, { data: vehicles, error: vehiclesError }] =
    await Promise.all([
      db
        .from("drivers")
        .select("driver_id, name, phone, cab_number")
        .is("deleted_at", null)
        .order("name", { ascending: true }),
      db.from("vehicles").select("vehicle_id, driver_id, cab_number").is("deleted_at", null),
    ]);
  if (driversError) throw driversError;
  if (vehiclesError) throw vehiclesError;

  const vehicleByDriver = new Map<number, { vehicle_id: number; cab_number: string }>();
  for (const vehicle of vehicles || []) {
    if (vehicle.driver_id != null) {
      vehicleByDriver.set(vehicle.driver_id, {
        vehicle_id: vehicle.vehicle_id,
        cab_number: vehicle.cab_number,
      });
    }
  }

  return (drivers || []).map((driver: any) => {
    const assigned = vehicleByDriver.get(driver.driver_id);
    return {
      driver_id: driver.driver_id,
      name: driver.name,
      phone: driver.phone,
      cab_number: driver.cab_number,
      vehicle_id: assigned?.vehicle_id ?? null,
      vehicle_cab: assigned?.cab_number ?? null,
    };
  });
}

export function vehicleSaveError(error: { message?: string }) {
  const message = error.message || "Could not save the vehicle";
  if (message.includes("vehicles_cab_number") || message.includes("cab_number")) {
    return "That cab number is already used by another vehicle.";
  }
  if (message.includes("dashcam_imei") || message.includes("vehicles_dashcam_imei")) {
    return "That IMEI is already fitted to another vehicle.";
  }
  if (message.includes("vehicles_one_driver") || message.includes("driver_id")) {
    return "That driver is already assigned to another vehicle.";
  }
  if (message.includes("vehicles_tracking_fields")) {
    return "A dashcam vehicle needs an IMEI and a dashcam account.";
  }
  return message;
}

export async function saveVehicle(vehicleId: number | null, input: VehicleInput) {
  const payload = {
    cab_number: input.cab_number.trim(),
    vehicle_type: input.vehicle_type,
    cab_capacity: input.cab_capacity,
    tracking_source: input.tracking_source,
    tracking_provider: input.tracking_source === "dashcam" ? input.tracking_provider : null,
    dashcam_imei: input.tracking_source === "dashcam" ? input.dashcam_imei?.trim() || null : null,
    parent_dashcam_enabled: input.tracking_source === "dashcam" && input.parent_dashcam_enabled,
    parent_dashcam_audio:
      input.tracking_source === "dashcam" && input.parent_dashcam_enabled && input.parent_dashcam_audio,
    driver_id: input.driver_id,
  };

  if (payload.driver_id != null) {
    let clearQuery = db
      .from("vehicles")
      .update({ driver_id: null })
      .eq("driver_id", payload.driver_id)
      .is("deleted_at", null);
    if (vehicleId != null) clearQuery = clearQuery.neq("vehicle_id", vehicleId);
    const { error: clearError } = await clearQuery;
    if (clearError) throw clearError;
  }

  if (vehicleId == null) {
    const { error } = await db.from("vehicles").insert(payload);
    if (error) throw error;
    return;
  }

  const { error } = await db.from("vehicles").update(payload).eq("vehicle_id", vehicleId);
  if (error) throw error;
}

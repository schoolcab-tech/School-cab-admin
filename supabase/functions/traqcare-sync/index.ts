import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

// Called by Supabase Cron (job "traqcare-sync"). Copies each dashcam's newest Traqcare
// position into driver_locations, where proximity_on_driver_location runs the 150 m
// pickup and drop-off geofence, then evaluates the vehicle alerts.

const SCHOOL_REACHED_METERS = 150;
const CAMERA_FRESH_SECONDS = 90;

type Row = Record<string, any>;

const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const traqcareBase = (Deno.env.get("TRAQCARE_BASE_URL") || "https://a1.traqcare.com/v2.12").replace(/\/$/, "");

const headers = {
  apikey: serviceKey,
  Authorization: `Bearer ${serviceKey}`,
  "Content-Type": "application/json",
};

const db = {
  async get(path: string): Promise<Row[]> {
    const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, { headers });
    if (!response.ok) throw new Error(`${path.split("?")[0]}: ${await response.text()}`);
    return response.json();
  },
  async send(path: string, method: string, body: unknown, prefer = "return=minimal"): Promise<Row[] | null> {
    const response = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      method,
      headers: { ...headers, Prefer: prefer },
      body: body == null ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${path.split("?")[0]}: ${await response.text()}`);
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  },
  async rpc(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const response = await fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers,
      body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error(`${name}: ${await response.text()}`);
    return response.json();
  },
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method !== "POST" && req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  let config: {
    api_key: string | null;
    sync_secret: string | null;
    providers?: { slug: string; gps_base_url: string; api_key: string | null }[];
  };
  try {
    config = await db.rpc("traqcare_sync_config");
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Config unavailable" }, 500);
  }
  if (!config.sync_secret || req.headers.get("x-sync-secret") !== config.sync_secret) {
    return json({ error: "Unauthorized" }, 401);
  }
  const providers = (config.providers || []).filter((provider) => provider.api_key);
  if (providers.length === 0 && config.api_key) {
    providers.push({ slug: "traqcare", gps_base_url: traqcareBase, api_key: config.api_key });
  }
  if (providers.length === 0) return json({ error: "Traqcare API key is not stored in Vault" }, 503);

  try {
    const fixes = await ingestDashcamFixes(providers);
    const proximity = await reevaluateDashcamProximity();
    const alerts = await evaluateAlerts();
    return json({ fixes, proximity, alerts });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Vehicle sync failed";
    console.error("[traqcare-sync]", message);
    return json({ error: message }, 502);
  }
});

async function ingestDashcamFixes(
  providers: { slug: string; gps_base_url: string; api_key: string | null }[]
) {
  const vehicles = await db.get(
    "vehicles?select=vehicle_id,driver_id,dashcam_imei,camera_offline_since,tracking_provider&tracking_source=eq.dashcam&dashcam_imei=not.is.null&driver_id=not.is.null&deleted_at=is.null"
  );
  if (vehicles.length === 0) return 0;

  const positionsByProvider = new Map<string, Map<string, Row>>();
  for (const provider of providers) {
    if (!provider.api_key) continue;
    const base = (provider.gps_base_url || traqcareBase).replace(/\/$/, "");
    const response = await fetch(`${base}/tracking/live?key=${encodeURIComponent(provider.api_key)}`, {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Traqcare live ${provider.slug} ${response.status}`);
    const payload = await response.json();
    const byImei = new Map<string, Row>();
    for (const row of payload.data || []) {
      if (row.deviceId) byImei.set(String(row.deviceId), row);
    }
    positionsByProvider.set(provider.slug, byImei);
  }

  const ids = vehicles.map((vehicle) => vehicle.driver_id).join(",");
  const stored = await db.get(`driver_locations?select=driver_id,last_seen_at,location_source&driver_id=in.(${ids})`);
  const storedById = new Map(stored.map((row) => [row.driver_id, row]));

  let fixes = 0;
  for (const vehicle of vehicles) {
    const slug = vehicle.tracking_provider || "traqcare";
    const row = positionsByProvider.get(slug)?.get(String(vehicle.dashcam_imei));
    const hasPosition = row && row.lat != null && row.lng != null && row.serverTime;
    const cameraOnline = Boolean(hasPosition && isFresh(row!.serverTime, CAMERA_FRESH_SECONDS) && row!.power !== false);
    await recordIgnition(vehicle.vehicle_id, row);

    const previous = storedById.get(vehicle.driver_id);
    const isNewFix =
      hasPosition &&
      (previous?.location_source !== "dashcam" ||
        !previous?.last_seen_at ||
        new Date(previous.last_seen_at).getTime() !== new Date(row!.serverTime).getTime());

    if (isNewFix) {
      await db.send(
        "driver_locations?on_conflict=driver_id",
        "POST",
        {
          driver_id: vehicle.driver_id,
          latitude: row!.lat,
          longitude: row!.lng,
          heading: row!.orientation ?? null,
          speed: row!.speed ?? null,
          status: row!.acc ? "on_trip" : "online",
          is_tracking_enabled: true,
          last_seen_at: row!.serverTime,
          updated_at: new Date().toISOString(),
          location_source: "dashcam",
          camera_online: cameraOnline,
        },
        "resolution=merge-duplicates,return=minimal"
      );
      fixes += 1;
    } else if (previous) {
      await db.send(
        `driver_locations?driver_id=eq.${vehicle.driver_id}&camera_online=isdistinct.${cameraOnline}`,
        "PATCH",
        { camera_online: cameraOnline }
      );
    }

    const offlineSince = cameraOnline ? null : vehicle.camera_offline_since || new Date().toISOString();
    if (offlineSince !== vehicle.camera_offline_since) {
      await db.send(`vehicles?vehicle_id=eq.${vehicle.vehicle_id}`, "PATCH", {
        camera_offline_since: offlineSince,
      });
    }
  }
  return fixes;
}

// Re-apply the current dashcam coordinate so proximity_on_driver_location runs
// even when Traqcare has not sent a new point. That trigger marks a student
// present inside 150 m and sends the 10, 5, and 2 minute alerts.
async function reevaluateDashcamProximity() {
  const trips = await db.get(
    "trip_sessions?select=trip_session_id,driver_id,trip_type,is_return_journey&status=in.(started,in_progress)"
  );
  const locations = await db.get(
    "driver_locations?select=driver_id,latitude,longitude,last_seen_at,location_source&location_source=eq.dashcam"
  );
  const locationById = new Map(locations.map((row) => [row.driver_id, row]));
  let checked = 0;
  for (const trip of trips) {
    const location = locationById.get(trip.driver_id);
    if (!location || location.latitude == null || location.longitude == null) continue;
    if (!isFresh(location.last_seen_at, 180)) continue;
    const studentEtas = await sequentialEtas(trip, location);
    await db.send(`driver_locations?driver_id=eq.${trip.driver_id}`, "PATCH", {
      latitude: location.latitude,
      student_etas: studentEtas,
    });
    checked += 1;
  }
  return checked;
}

async function sequentialEtas(trip: Row, location: Row) {
  const returning = returnTrip(trip);
  const rows = await db.get(
    `trip_students?select=student_id,pickup_status,drop_status,pickup_order,drop_order,pickup_latitude,pickup_longitude,drop_latitude,drop_longitude,students(pickup_latitude,pickup_longitude)&trip_session_id=eq.${trip.trip_session_id}`
  );
  const pending = rows
    .filter((row) => {
      const status = returning ? row.drop_status : row.pickup_status;
      return !["picked_up", "dropped", "dropped_off", "absent", "cancelled"].includes(status);
    })
    .sort((a, b) => {
      const ao = returning ? a.drop_order : a.pickup_order;
      const bo = returning ? b.drop_order : b.pickup_order;
      return (ao ?? 999) - (bo ?? 999);
    });
  const etas: Record<string, number> = {};
  let cumulative = 0;
  let prevLat = Number(location.latitude);
  let prevLng = Number(location.longitude);
  for (const row of pending) {
    const student = row.students || {};
    const lat = Number(
      returning
        ? row.drop_latitude ?? student.pickup_latitude ?? row.pickup_latitude
        : row.pickup_latitude ?? student.pickup_latitude
    );
    const lng = Number(
      returning
        ? row.drop_longitude ?? student.pickup_longitude ?? row.pickup_longitude
        : row.pickup_longitude ?? student.pickup_longitude
    );
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const roadKm = (distanceMeters(prevLat, prevLng, lat, lng) / 1000) * 1.4;
    cumulative += Math.round((roadKm / 30) * 60);
    etas[String(row.student_id)] = Math.max(cumulative, 1);
    cumulative += 2;
    prevLat = lat;
    prevLng = lng;
  }
  return etas;
}

// Drop-off and pickup arrival notices come from proximity_on_driver_location on the
// write above, so this job does not send a second one.
async function evaluateAlerts() {
  const sent: string[] = [];
  const trips = await db.get(
    "trip_sessions?select=trip_session_id,driver_id,school_id,trip_type,is_return_journey,status,actual_start_time,scheduled_start_time&status=in.(started,in_progress)"
  );
  const schedules = await db.get(
    "driver_trip_schedules?select=driver_id,school_id,morning_start_time,evening_start_time,is_active&is_active=eq.true"
  );
  const drivers = await db.get(
    "drivers?select=driver_id,user_id,name,cab_number,notification_token,tracking_source,off_route_meters,reminder_lead_minutes,camera_offline_since,schools_serving"
  );
  const locations = await db.get(
    "driver_locations?select=driver_id,latitude,longitude,last_seen_at,camera_online,location_source"
  );
  const schools = await db.get("schools?select=school_id,name,latitude,longitude");
  const driverById = new Map(drivers.map((driver) => [driver.driver_id, driver]));
  const locationById = new Map(locations.map((row) => [row.driver_id, row]));
  const schoolById = new Map(schools.map((school) => [school.school_id, school]));
  const activeDriverIds = new Set(trips.map((trip) => trip.driver_id));

  for (const trip of trips) {
    const driver = driverById.get(trip.driver_id);
    const location = locationById.get(trip.driver_id);
    const school = trip.school_id != null ? schoolById.get(trip.school_id) : null;
    if (!driver || !location || location.latitude == null) continue;
    if (driver.tracking_source !== "dashcam") {
      const online = location.camera_online === true && isFresh(location.last_seen_at, CAMERA_FRESH_SECONDS);
      const since = online ? null : driver.camera_offline_since || new Date().toISOString();
      if (since !== driver.camera_offline_since) {
        await db.send(`drivers?driver_id=eq.${driver.driver_id}`, "PATCH", { camera_offline_since: since });
        driver.camera_offline_since = since;
      }
    }
    const atSchool =
      school?.latitude != null &&
      school?.longitude != null &&
      distanceMeters(location.latitude, location.longitude, school.latitude, school.longitude) <=
        SCHOOL_REACHED_METERS;

    if (await claim(driver.driver_id, `trip_started:${trip.trip_session_id}`, 24 * 60)) {
      const label = school?.name || "the school";
      await notifyAdmins(trip.school_id, {
        type: "trip_started",
        title: "Route started",
        message: `${driver.cab_number || driver.name || "A cab"} started its route for ${label}.`,
      });
      if (trip.school_id != null) {
        await db
          .send("trip_start_alerts", "POST", {
            driver_id: driver.driver_id,
            school_id: trip.school_id,
            alert_type: returnTrip(trip) ? "evening" : "morning",
            expected_start_time: trip.scheduled_start_time || new Date().toISOString(),
            alert_date: kolkataDate(),
            alert_sent_at: new Date().toISOString(),
            status: "pending",
            notes: "Route start recorded from the vehicle source flag.",
          })
          .catch(() => null);
      }
      sent.push("trip_started");
    }

    if (!atSchool && cameraOfflineLongEnough(driver, location)) {
      if (await claim(driver.driver_id, `camera_off:${trip.trip_session_id}`, 10)) {
        await notifyAdmins(trip.school_id, {
          type: "camera_off",
          title: "Cab camera off",
          message: `${driver.cab_number || "A cab"} camera has been off for 30 seconds and has not reached the school.`,
        });
        sent.push("camera_off");
      }
    }

    if (driver.off_route_meters != null && !atSchool) {
      const offRoute = await isOffRoute(trip, location, school, driver.off_route_meters);
      if (offRoute && (await claim(driver.driver_id, `off_route:${trip.trip_session_id}`, 5))) {
        await notifyAdmins(trip.school_id, {
          type: "off_route",
          title: "Cab left the route",
          message: `${driver.cab_number || "A cab"} is more than ${driver.off_route_meters} m off its route.`,
        });
        sent.push("off_route");
      }
    }

    await pickupDelayAlerts(trip, driver, sent);
  }

  for (const schedule of schedules) {
    if (activeDriverIds.has(schedule.driver_id)) continue;
    const driver = driverById.get(schedule.driver_id);
    if (!driver?.reminder_lead_minutes) continue;
    const expected = expectedStartToday(schedule);
    if (!expected) continue;
    const leadMs = driver.reminder_lead_minutes * 60 * 1000;
    const untilStart = expected.getTime() - Date.now();
    if (untilStart <= leadMs && untilStart > -5 * 60 * 1000) {
      if (await claim(driver.driver_id, `driver_reminder:${kolkataDate()}:${schedule.school_id}`, 24 * 60)) {
        await notifyUser(driver.user_id, driver.notification_token, {
          type: "route_reminder",
          title: "Route start reminder",
          message: `Your route is scheduled to start in ${driver.reminder_lead_minutes} minutes.`,
        });
        sent.push("driver_reminder");
      }
    }
    const lateMs = Date.now() - expected.getTime();
    if (lateMs >= 15 * 60 * 1000) {
      if (await claim(driver.driver_id, `route_delay:${kolkataDate()}:${schedule.school_id}`, 5)) {
        await notifyAdmins(schedule.school_id, {
          type: "route_delay",
          title: "Driver delay",
          message: `${driver.cab_number || "A cab"} is ${Math.floor(lateMs / 60000)} minutes past its scheduled start.`,
        });
        sent.push("route_delay");
      }
    }
  }

  return sent;
}

async function pickupDelayAlerts(trip: Row, driver: Row, sent: string[]) {
  if (returnTrip(trip)) return;
  const rows = await db.get(
    `trip_students?select=trip_student_id,student_id,pickup_status,estimated_pickup_time,students(name,user_id,notification_token,pickup_time)&trip_session_id=eq.${trip.trip_session_id}`
  );
  for (const row of rows) {
    if (["picked_up", "absent", "cancelled"].includes(row.pickup_status)) continue;
    const due = pickupDue(row);
    if (!due) continue;
    const lateMs = Date.now() - due.getTime();
    if (lateMs < 5 * 60 * 1000) continue;
    const student = row.students || {};
    const minutes = Math.floor(lateMs / 60000);
    if (await claim(driver.driver_id, `pickup_delay:${row.trip_student_id}`, 5)) {
      await notifyAdmins(trip.school_id, {
        type: "pickup_delay",
        title: minutes >= 15 ? "Pickup delay over 15 minutes" : "Pickup delay",
        message: `${student.name || "A student"} on ${driver.cab_number || "a cab"} is ${minutes} minutes late for pickup.`,
      });
      sent.push("pickup_delay");
    }
    if (lateMs >= 10 * 60 * 1000 && student.user_id) {
      if (await claim(driver.driver_id, `parent_pickup_10:${row.trip_student_id}`, 24 * 60)) {
        await notifyUser(student.user_id, student.notification_token, {
          type: "pickup_delay_parent",
          title: "Pickup is delayed",
          message: `${student.name || "Your child"}'s pickup is delayed by ${minutes} minutes.`,
        });
        sent.push("parent_pickup_10");
      }
    }
  }
}

async function isOffRoute(trip: Row, location: Row, school: Row | null | undefined, meters: number) {
  const stops = await db.get(
    `trip_students?select=pickup_latitude,pickup_longitude,drop_latitude,drop_longitude,pickup_order,drop_order&trip_session_id=eq.${trip.trip_session_id}`
  );
  const returning = returnTrip(trip);
  const points: { lat: number; lng: number }[] = [];
  if (returning && school?.latitude != null) points.push({ lat: school.latitude, lng: school.longitude });
  const ordered = [...stops].sort((a, b) => {
    const ao = returning ? a.drop_order : a.pickup_order;
    const bo = returning ? b.drop_order : b.pickup_order;
    return (ao ?? 999) - (bo ?? 999);
  });
  for (const stop of ordered) {
    const lat = returning ? stop.drop_latitude : stop.pickup_latitude;
    const lng = returning ? stop.drop_longitude : stop.pickup_longitude;
    if (lat != null && lng != null) points.push({ lat, lng });
  }
  if (!returning && school?.latitude != null) points.push({ lat: school.latitude, lng: school.longitude });
  if (points.length < 2) return false;
  let nearest = Infinity;
  const here = { lat: location.latitude, lng: location.longitude };
  for (let i = 0; i < points.length - 1; i += 1) {
    nearest = Math.min(nearest, distanceToSegment(here, points[i], points[i + 1]));
  }
  return nearest > meters;
}

async function notifyAdmins(schoolId: number | null, note: { type: string; title: string; message: string }) {
  const roles = await db.get("user_roles?select=user_id,role&role=in.(master_admin,admin)");
  const recipients = new Set(roles.map((row) => row.user_id).filter(Boolean));
  if (schoolId != null) {
    const schoolAdmins = await db.get(`school_admins?select=user_id&school_id=eq.${schoolId}&is_active=eq.true`);
    for (const row of schoolAdmins) {
      if (row.user_id) recipients.add(row.user_id);
    }
  }
  for (const userId of recipients) {
    await notifyUser(userId, null, note);
  }
}

async function notifyUser(
  userId: string | null,
  token: string | null,
  note: { type: string; title: string; message: string }
) {
  if (!userId) return;
  await db.send("notifications", "POST", {
    user_id: userId,
    type: note.type,
    title: note.title,
    message: note.message,
    is_read: false,
  });
  if (token) {
    await db
      .send("push_notification_queue", "POST", {
        user_id: userId,
        notification_token: token,
        title: note.title,
        message: note.message,
        status: "pending",
        data: { type: note.type },
      })
      .catch(() => null);
  }
}

// Runs every 10 seconds, and two runs can overlap, so the first send is claimed with
// an insert that ignores duplicates: only the run that creates the row sends.
async function claim(driverId: number, alertKey: string, intervalMinutes: number) {
  const date = kolkataDate();
  const now = new Date();
  const created = await db.send(
    "vehicle_alert_log?on_conflict=driver_id,alert_key,alert_date",
    "POST",
    { driver_id: driverId, alert_key: alertKey, alert_date: date, last_sent_at: now.toISOString() },
    "resolution=ignore-duplicates,return=representation"
  );
  if (created && created.length > 0) return true;

  const cutoff = new Date(now.getTime() - intervalMinutes * 60 * 1000).toISOString();
  const renewed = await db.send(
    `vehicle_alert_log?driver_id=eq.${driverId}&alert_key=eq.${encodeURIComponent(alertKey)}&alert_date=eq.${date}&last_sent_at=lt.${encodeURIComponent(cutoff)}`,
    "PATCH",
    { last_sent_at: now.toISOString() },
    "return=representation"
  );
  return Boolean(renewed && renewed.length > 0);
}

// Feeds the auto trip engine (auto_trip_tick). Engine on/off is stored in
// vehicle_ignition_state by record_vehicle_ignition. Best effort: a failure here
// never affects the location sync.
async function recordIgnition(vehicleId: number, row: Row | undefined) {
  if (!row || !row.serverTime) return;
  const raw = row.acc ?? row.ignition;
  if (raw === undefined || raw === null) return;
  const on = raw === true || raw === 1 || raw === "1" || String(raw).toLowerCase() === "true" || String(raw).toLowerCase() === "on";
  await db
    .rpc("record_vehicle_ignition", { p_vehicle_id: vehicleId, p_on: on, p_at: row.serverTime })
    .catch(() => null);
}

function cameraOfflineLongEnough(driver: Row, location: Row) {
  if (location.camera_online === true) return false;
  if (!driver.camera_offline_since) return false;
  return Date.now() - new Date(driver.camera_offline_since).getTime() >= 30 * 1000;
}

function pickupDue(row: Row) {
  if (row.estimated_pickup_time) return new Date(row.estimated_pickup_time);
  const clock = row.students?.pickup_time;
  if (!clock || !/^\d{2}:\d{2}/.test(clock)) return null;
  const [hours, minutes] = clock.split(":").map(Number);
  return new Date(
    `${kolkataDate()}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00+05:30`
  );
}

function expectedStartToday(schedule: Row) {
  const hour = new Date().toLocaleString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" });
  const clock = Number(hour) < 14 ? schedule.morning_start_time : schedule.evening_start_time;
  if (!clock) return null;
  const match = String(clock).match(/(\d{2}):(\d{2})/);
  if (!match) return null;
  return new Date(`${kolkataDate()}T${match[1]}:${match[2]}:00+05:30`);
}

function returnTrip(trip: Row) {
  if (trip.is_return_journey) return true;
  const type = String(trip.trip_type || "").toLowerCase();
  return type.includes("drop") || type.includes("return") || type.includes("evening");
}

function isFresh(iso: string | null | undefined, maxAgeSeconds: number) {
  if (!iso) return false;
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return false;
  return Date.now() - time <= maxAgeSeconds * 1000;
}

function kolkataDate() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number) {
  const radius = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(a));
}

function distanceToSegment(
  point: { lat: number; lng: number },
  start: { lat: number; lng: number },
  end: { lat: number; lng: number }
) {
  const scale = 111320 * Math.cos((point.lat * Math.PI) / 180);
  const bx = (end.lng - start.lng) * scale;
  const by = (end.lat - start.lat) * 111320;
  const px = (point.lng - start.lng) * scale;
  const py = (point.lat - start.lat) * 111320;
  const length = bx * bx + by * by;
  let t = length === 0 ? 0 : (px * bx + py * by) / length;
  t = Math.max(0, Math.min(1, t));
  const dx = px - t * bx;
  const dy = py - t * by;
  return Math.sqrt(dx * dx + dy * dy);
}

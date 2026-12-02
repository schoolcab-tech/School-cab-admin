const SUPABASE_URL = "https://wusekilmebfbikwspiic.supabase.co";
const SCHOOL_REACHED_METERS = 150;

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const result = await runVehicleSync({
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    token: process.env.TRAQCARE_ACCESS_TOKEN,
    base: process.env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
  });
  res.status(result.status).json(result.body);
}

export async function runVehicleSync({ serviceKey, token, base }) {
  if (!serviceKey) {
    return { status: 503, body: { error: "SUPABASE_SERVICE_ROLE_KEY is not set" } };
  }
  const db = supabaseRest(serviceKey);
  try {
    const drivers = await db.get(
      "drivers?select=driver_id,user_id,name,cab_number,notification_token,tracking_source,dashcam_imei,off_route_meters,reminder_lead_minutes,camera_offline_since,schools_serving&tracking_source=eq.dashcam&dashcam_imei=not.is.null"
    );
    let fixes = 0;
    if (token && drivers.length > 0) {
      fixes = await ingestDashcamFixes(db, drivers, token, base);
    }
    const alerts = await evaluateAlerts(db);
    return { status: 200, body: { dashcamDrivers: drivers.length, fixes, alerts } };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Vehicle sync failed";
    return { status: 502, body: { error: message } };
  }
}

function supabaseRest(serviceKey) {
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
  };
  return {
    async get(path) {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    },
    async send(path, method, body, prefer) {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
        method,
        headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) },
        body: body == null ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await response.text());
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    },
  };
}

async function ingestDashcamFixes(db, drivers, token, base) {
  const apiUrl = base.replace(/\/$/, "");
  const imeis = [...new Set(drivers.map((driver) => driver.dashcam_imei).filter(Boolean))];
  const response = await fetch(
    `${apiUrl}/tracking/live-data?imeis=${encodeURIComponent(imeis.join(","))}`,
    { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } }
  );
  if (!response.ok) throw new Error(`Traqcare live-data ${response.status}`);
  const payload = await response.json();
  const byImei = new Map();
  for (const row of payload.trackingData || []) {
    if (row.deviceId) byImei.set(String(row.deviceId), row);
  }

  let fixes = 0;
  const now = new Date().toISOString();
  for (const driver of drivers) {
    const row = byImei.get(String(driver.dashcam_imei));
    const fresh = row && row.lat != null && row.lng != null && isFresh(row.serverTime, 90);
    const cameraOnline = Boolean(fresh && row.power !== false);
    if (fresh) {
      await db.send(
        "driver_locations?on_conflict=driver_id",
        "POST",
        {
          driver_id: driver.driver_id,
          latitude: row.lat,
          longitude: row.lng,
          heading: row.orientation ?? null,
          speed: row.speed ?? null,
          status: "on_trip",
          is_tracking_enabled: true,
          last_seen_at: now,
          updated_at: now,
          location_source: "dashcam",
          camera_online: cameraOnline,
        },
        "resolution=merge-duplicates,return=minimal"
      );
      fixes += 1;
    }
    await db.send(
      `drivers?driver_id=eq.${driver.driver_id}`,
      "PATCH",
      { camera_offline_since: cameraOnline ? null : driver.camera_offline_since || now },
      "return=minimal"
    );
  }
  return fixes;
}

// Drop-off messages stay on the existing driver_locations trigger, so a dashcam
// fix written above notifies the parent once. This job does not send a second one.
async function evaluateAlerts(db) {
  const sent = [];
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
      const online = location.camera_online === true && isFresh(location.last_seen_at, 90);
      const since = online ? null : driver.camera_offline_since || new Date().toISOString();
      if (since !== driver.camera_offline_since) {
        await db.send(
          `drivers?driver_id=eq.${driver.driver_id}`,
          "PATCH",
          { camera_offline_since: since },
          "return=minimal"
        );
        driver.camera_offline_since = since;
      }
    }
    const atSchool =
      school?.latitude != null &&
      school?.longitude != null &&
      distanceMeters(location.latitude, location.longitude, school.latitude, school.longitude) <=
        SCHOOL_REACHED_METERS;

    if (await claim(db, driver.driver_id, `trip_started:${trip.trip_session_id}`, 24 * 60)) {
      const label = school?.name || "the school";
      await notifyAdmins(db, trip.school_id, {
        type: "trip_started",
        title: "Route started",
        message: `${driver.cab_number || driver.name || "A cab"} started its route for ${label}.`,
      });
      if (trip.school_id != null) {
        await db.send(
          "trip_start_alerts",
          "POST",
          {
            driver_id: driver.driver_id,
            school_id: trip.school_id,
            alert_type: returnTrip(trip) ? "evening" : "morning",
            expected_start_time: trip.scheduled_start_time || new Date().toISOString(),
            alert_date: kolkataDate(),
            alert_sent_at: new Date().toISOString(),
            status: "pending",
            notes: "Route start recorded from the vehicle source flag.",
          },
          "return=minimal"
        ).catch(() => null);
      }
      sent.push("trip_started");
    }

    if (!atSchool && cameraOfflineLongEnough(driver, location)) {
      if (await claim(db, driver.driver_id, `camera_off:${trip.trip_session_id}`, 10)) {
        await notifyAdmins(db, trip.school_id, {
          type: "camera_off",
          title: "Cab camera off",
          message: `${driver.cab_number || "A cab"} camera has been off for 30 seconds and has not reached the school.`,
        });
        sent.push("camera_off");
      }
    }

    if (driver.off_route_meters != null && !atSchool) {
      const offRoute = await isOffRoute(db, trip, location, school, driver.off_route_meters);
      if (offRoute && (await claim(db, driver.driver_id, `off_route:${trip.trip_session_id}`, 5))) {
        await notifyAdmins(db, trip.school_id, {
          type: "off_route",
          title: "Cab left the route",
          message: `${driver.cab_number || "A cab"} is more than ${driver.off_route_meters} m off its route.`,
        });
        sent.push("off_route");
      }
    }

    await pickupDelayAlerts(db, trip, driver, sent);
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
      if (await claim(db, driver.driver_id, `driver_reminder:${kolkataDate()}:${schedule.school_id}`, 24 * 60)) {
        await notifyUser(db, driver.user_id, driver.notification_token, {
          type: "route_reminder",
          title: "Route start reminder",
          message: `Your route is scheduled to start in ${driver.reminder_lead_minutes} minutes.`,
        });
        sent.push("driver_reminder");
      }
    }
    const lateMs = Date.now() - expected.getTime();
    if (lateMs >= 15 * 60 * 1000) {
      if (await claim(db, driver.driver_id, `route_delay:${kolkataDate()}:${schedule.school_id}`, 5)) {
        const minutes = Math.floor(lateMs / 60000);
        await notifyAdmins(db, schedule.school_id, {
          type: "route_delay",
          title: minutes >= 15 ? "Driver delay" : "Driver delay",
          message: `${driver.cab_number || "A cab"} is ${minutes} minutes past its scheduled start.`,
        });
        sent.push("route_delay");
      }
    }
  }

  return sent;
}

async function pickupDelayAlerts(db, trip, driver, sent) {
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
    if (await claim(db, driver.driver_id, `pickup_delay:${row.trip_student_id}`, 5)) {
      await notifyAdmins(db, trip.school_id, {
        type: "pickup_delay",
        title: minutes >= 15 ? "Pickup delay over 15 minutes" : "Pickup delay",
        message: `${student.name || "A student"} on ${driver.cab_number || "a cab"} is ${minutes} minutes late for pickup.`,
      });
      sent.push("pickup_delay");
    }
    if (lateMs >= 10 * 60 * 1000 && student.user_id) {
      if (await claim(db, driver.driver_id, `parent_pickup_10:${row.trip_student_id}`, 24 * 60)) {
        await notifyUser(db, student.user_id, student.notification_token, {
          type: "pickup_delay_parent",
          title: "Pickup is delayed",
          message: `${student.name || "Your child"}'s pickup is delayed by ${minutes} minutes.`,
        });
        sent.push("parent_pickup_10");
      }
    }
  }
}

async function isOffRoute(db, trip, location, school, meters) {
  const stops = await db.get(
    `trip_students?select=pickup_latitude,pickup_longitude,drop_latitude,drop_longitude,pickup_order,drop_order&trip_session_id=eq.${trip.trip_session_id}`
  );
  const returning = returnTrip(trip);
  const points = [];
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

async function notifyAdmins(db, schoolId, note) {
  const roles = await db.get("user_roles?select=user_id,role&role=in.(master_admin,admin)");
  const recipients = new Set(roles.map((row) => row.user_id).filter(Boolean));
  if (schoolId != null) {
    const schoolAdmins = await db.get(
      `school_admins?select=user_id&school_id=eq.${schoolId}&is_active=eq.true`
    );
    for (const row of schoolAdmins) {
      if (row.user_id) recipients.add(row.user_id);
    }
  }
  for (const userId of recipients) {
    await notifyUser(db, userId, null, note);
  }
}

async function notifyUser(db, userId, token, note) {
  if (!userId) return;
  await db.send(
    "notifications",
    "POST",
    {
      user_id: userId,
      type: note.type,
      title: note.title,
      message: note.message,
      is_read: false,
    },
    "return=minimal"
  );
  if (token) {
    await db.send(
      "push_notification_queue",
      "POST",
      {
        user_id: userId,
        notification_token: token,
        title: note.title,
        message: note.message,
        status: "pending",
        data: { type: note.type },
      },
      "return=minimal"
    ).catch(() => null);
  }
}

async function claim(db, driverId, alertKey, intervalMinutes) {
  const date = kolkataDate();
  const existing = await db.get(
    `vehicle_alert_log?select=id,last_sent_at&driver_id=eq.${driverId}&alert_key=eq.${encodeURIComponent(alertKey)}&alert_date=eq.${date}`
  );
  const now = new Date();
  if (!existing.length) {
    await db.send(
      "vehicle_alert_log",
      "POST",
      { driver_id: driverId, alert_key: alertKey, alert_date: date, last_sent_at: now.toISOString() },
      "return=minimal"
    );
    return true;
  }
  const last = new Date(existing[0].last_sent_at).getTime();
  if (now.getTime() - last < intervalMinutes * 60 * 1000) return false;
  await db.send(
    `vehicle_alert_log?id=eq.${existing[0].id}`,
    "PATCH",
    { last_sent_at: now.toISOString() },
    "return=minimal"
  );
  return true;
}

function cameraOfflineLongEnough(driver, location) {
  if (location.camera_online === true) return false;
  if (!driver.camera_offline_since) return false;
  return Date.now() - new Date(driver.camera_offline_since).getTime() >= 30 * 1000;
}

function pickupDue(row) {
  if (row.estimated_pickup_time) return new Date(row.estimated_pickup_time);
  const clock = row.students?.pickup_time;
  if (!clock || !/^\d{2}:\d{2}/.test(clock)) return null;
  const [hours, minutes] = clock.split(":").map(Number);
  const due = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(due);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return new Date(`${year}-${month}-${day}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00+05:30`);
}

function expectedStartToday(schedule) {
  const hour = new Date().toLocaleString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" });
  const clock = Number(hour) < 14 ? schedule.morning_start_time : schedule.evening_start_time;
  if (!clock) return null;
  const match = String(clock).match(/(\d{2}):(\d{2})/);
  if (!match) return null;
  const date = kolkataDate();
  return new Date(`${date}T${match[1]}:${match[2]}:00+05:30`);
}

function returnTrip(trip) {
  if (trip.is_return_journey) return true;
  const type = String(trip.trip_type || "").toLowerCase();
  return type.includes("drop") || type.includes("return") || type.includes("evening");
}

function isFresh(iso, maxAgeSeconds) {
  if (!iso) return false;
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return false;
  return Date.now() - time <= maxAgeSeconds * 1000;
}

function kolkataDate() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const radius = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(a));
}

function distanceToSegment(point, start, end) {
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

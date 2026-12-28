import {
  callerCanWatch,
  getUser,
  isAdmin,
  playerConfigFor,
  playerSession,
  restGet,
  TRAQCARE_API,
  traqcareErrorMessage,
} from "./vehicle-player.js";

/**
 * Everything the admin Dashcam page needs from TraqCare, except opening the live
 * player (that is vehicle-player.js). Staff only. The API key never leaves here.
 *
 * GET  ?action=fleet                               state of every dashcam cab (admins)
 * GET  ?action=status|today|alerts|recordings|files|history&driverId=&schoolId=
 * POST ?action=upload|stop  { driverId, schoolId, fileId? }
 */
export default async function handler(req, res) {
  const result = await dashcamPayload({
    method: req.method,
    query: req.query || {},
    body: req.body,
    authorization: req.headers.authorization || "",
    apiKey: process.env.TRAQCARE_API_KEY,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
  });
  res.setHeader("Cache-Control", "no-store");
  res.status(result.status).json(result.body);
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// A connected camera sends at least a heartbeat a minute. After 90 seconds of
// silence TraqCare answers video requests with "Device not logged in". The
// location sync uses the same limit.
const ONLINE_WITHIN_MS = 90 * 1000;
const ENGINE_WINDOW_MS = 3 * MINUTE;
// Without a new position (no GPS signal, or a wrong camera clock) every heartbeat
// repeats the last position and speed.
const GPS_WINDOW_MS = 2 * HOUR;
const GPS_STUCK_MINUTES = 10;
const CALL_TIMEOUT_MS = 10 * 1000;
const FILES_TIMEOUT_MS = 25 * 1000;
const POST_ACTIONS = new Set(["upload", "stop"]);
const CAB_ACTIONS = { status, today, alerts, recordings, files, history, upload, stop };

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function dashcamPayload({ method, query, body, authorization, apiKey, serviceKey }) {
  try {
    const action = String(query.action || "");
    if (action !== "fleet" && !Object.hasOwn(CAB_ACTIONS, action)) {
      throw new ApiError(400, "Unknown dashcam action");
    }
    if (method !== (POST_ACTIONS.has(action) ? "POST" : "GET")) {
      throw new ApiError(405, "Method not allowed");
    }

    const jwt = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    const user = jwt ? await getUser(jwt) : null;
    if (!user) throw new ApiError(401, "Your sign-in has expired. Sign in again.");
    const db = { key: serviceKey || jwt, userJwt: serviceKey ? null : jwt };
    const input = { ...query, ...parseBody(body) };
    const keys = { apiKey, serviceKey };

    if (action === "fleet") return { status: 200, body: await fleet(db, user.id, keys) };
    const cab = await resolveCab(db, user.id, input, keys);
    return { status: 200, body: await CAB_ACTIONS[action](cab, input) };
  } catch (error) {
    if (error instanceof ApiError) return { status: error.status, body: { error: error.message } };
    console.error("dashcam endpoint error", error);
    return { status: 502, body: { error: "Something went wrong while reading the dashcam. Try again." } };
  }
}

function parseBody(body) {
  if (!body) return {};
  if (typeof body === "object") return body;
  try {
    return JSON.parse(body);
  } catch {
    throw new ApiError(400, "The request was not valid");
  }
}

// ---------------------------------------------------------------- access

async function resolveCab(db, userId, input, keys) {
  const driverId = Number(input.driverId);
  const schoolId = input.schoolId ? Number(input.schoolId) : null;
  if (!Number.isInteger(driverId)) throw new ApiError(400, "Pick a cab first");

  // Admins may open every cab; for everyone else access is per school.
  const admin = await isAdmin({ ...db, userId });
  if (!admin && (await callerCanWatch({ ...db, userId, schoolId, studentId: null, driverId })) !== "staff") throw new ApiError(403, "You do not have access to this cab's dashcam");

  const [drivers, vehicles] = await Promise.all([
    restGet(
      db.key,
      `drivers?select=schools_serving,tracking_source,dashcam_imei,tracking_provider&driver_id=eq.${driverId}`,
      db.userJwt
    ),
    restGet(
      db.key,
      `vehicles?select=tracking_source,dashcam_imei,tracking_provider&driver_id=eq.${driverId}&deleted_at=is.null`,
      db.userJwt
    ),
  ]);
  const driver = drivers[0];
  const device = vehicles[0] || driver;
  if (!driver || device?.tracking_source !== "dashcam" || !device?.dashcam_imei) {
    throw new ApiError(404, "This cab is not set to a dashcam. Add the camera's IMEI in the vehicle form.");
  }
  const schools = Array.isArray(driver.schools_serving) ? driver.schools_serving.map(Number) : [];
  if (!admin && !schools.includes(schoolId)) throw new ApiError(403, "You do not have access to this cab's dashcam");

  return {
    driverId,
    imei: String(device.dashcam_imei).trim(),
    apiKey: await accountKey(device.tracking_provider || "traqcare", keys),
  };
}

async function accountKey(slug, { apiKey, serviceKey }) {
  const config = serviceKey ? await playerConfigFor(serviceKey, slug) : null;
  const key = config?.api_key || (slug === "traqcare" ? apiKey : null);
  if (!key) {
    throw new ApiError(503, `No API key is saved for the "${slug}" dashcam account, so its cameras cannot be read`);
  }
  return key;
}

// ---------------------------------------------------------------- TraqCare calls

async function traqcare(apiKey, path, { params = {}, body, timeout = CALL_TIMEOUT_MS } = {}) {
  const url = `${TRAQCARE_API}${path}?${new URLSearchParams({ ...params, key: apiKey })}`;
  let response;
  let data;
  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
    });
    data = await response.json().catch(() => null);
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    // Never log the error object or URL: the URL carries the API key.
    console.error(`TraqCare ${path} ${timedOut ? "timed out" : "unreachable"}`);
    throw timedOut
      ? new ApiError(504, "TraqCare took too long to answer. Try again in a minute.")
      : new ApiError(502, "TraqCare is not responding. Try again in a minute.");
  }
  if (!response.ok) {
    console.error(`TraqCare ${path} failed: ${response.status}`);
    throw new ApiError(response.status, traqcareErrorMessage(response.status));
  }
  if (!data) throw new ApiError(502, "TraqCare sent an answer we could not read. Try again in a minute.");
  return data;
}

// ---------------------------------------------------------------- live state

async function fleet(db, userId, keys) {
  if (!(await isAdmin({ ...db, userId }))) throw new ApiError(403, "Only admins can see all dashcams");
  const vehicles = await restGet(
    db.key,
    "vehicles?select=driver_id,dashcam_imei,tracking_provider&tracking_source=eq.dashcam&dashcam_imei=not.is.null&driver_id=not.is.null&deleted_at=is.null",
    db.userJwt
  );
  const bySlug = new Map();
  for (const vehicle of vehicles) {
    const slug = vehicle.tracking_provider || "traqcare";
    bySlug.set(slug, [...(bySlug.get(slug) || []), vehicle]);
  }

  // One account failing must not hide the cabs of the other.
  const groups = await Promise.all(
    [...bySlug].map(async ([slug, cabs]) => {
      try {
        const apiKey = await accountKey(slug, keys);
        const feeds = await readFeeds(apiKey);
        return Promise.all(
          cabs.map(async (cab) => ({
            driverId: cab.driver_id,
            status: await buildStatus(apiKey, String(cab.dashcam_imei).trim(), feeds),
            error: null,
          }))
        );
      } catch (error) {
        const message = error instanceof ApiError ? error.message : "This dashcam account could not be read";
        return cabs.map((cab) => ({ driverId: cab.driver_id, status: null, error: message }));
      }
    })
  );
  return { cabs: groups.flat(), checkedAt: new Date().toISOString() };
}

async function status(cab) {
  return buildStatus(cab.apiKey, cab.imei, await readFeeds(cab.apiKey, cab.imei));
}

async function readFeeds(apiKey, imei) {
  const [live, devices] = await Promise.all([
    traqcare(apiKey, "/tracking/live", { params: imei ? { imei } : {} }),
    // Only names, channels and account membership come from here, so it may fail.
    traqcare(apiKey, "/tracking/video/devices").catch(() => null),
  ]);
  return {
    live: new Map((live.data || []).map((row) => [String(row.deviceId), row])),
    devices: devices ? new Map((devices.devices || []).map((row) => [String(row.imei), row])) : null,
  };
}

/**
 * Times come from /tracking/live, not /tracking/video/devices: the devices feed
 * returns some cabs' `lastUpdate` and `vehicleStatus` against the wrong camera
 * (checked against /tracking/past on 22 Dec 2026).
 */
async function buildStatus(apiKey, imei, { live, devices }) {
  const row = live.get(imei);
  const device = devices?.get(imei);
  const lastUpdate = row?.serverTime || null;
  const age = lastUpdate ? Date.now() - Date.parse(lastUpdate) : Infinity;
  const online = age < ONLINE_WITHIN_MS;
  const speed = numberOrNull(row?.speed);
  const [engine, gpsStuck] = online
    ? await Promise.all([engineState(apiKey, imei, row), isGpsStuck(apiKey, imei, row)])
    : ["unknown", false];

  let motion = null;
  if (online && !gpsStuck) {
    if (engine === "off") motion = "stopped";
    // Without real readings, TraqCare just repeats the last known movement.
    else if (engine === "on") motion = { m: "moving", i: "idle", s: "stopped" }[row.vehicleStatus] || null;
  }

  return {
    imei,
    // null when the devices list could not be read.
    onAccount: Boolean(row || device) || (devices ? false : null),
    online,
    engine,
    motion,
    gpsStuck,
    motionSince: online && !gpsStuck ? row.vehicleStatusStart || null : null,
    speed: engine === "unknown" || gpsStuck ? null : speed,
    voltage: numberOrNull(row?.voltage_level ?? row?.externalVolt),
    power: row?.power == null ? null : Boolean(row.power),
    address: row?.address || null,
    lat: numberOrNull(row?.lat),
    lng: numberOrNull(row?.lng),
    heading: numberOrNull(row?.orientation),
    totalKm: numberOrNull(row?.cumulativeDistance),
    channels: device?.channels ?? null,
    subscription: device?.status ?? null,
    lastUpdate,
  };
}

/**
 * Online cabs only. These cameras are powered by the ignition, so with the
 * engine off they go silent and the cab shows as offline.
 *
 * A healthy running camera sends acc 1 in its history every few seconds, plus a
 * once-a-minute heartbeat that always says acc 0, even at 60 km/h. A camera
 * sending only heartbeats has power but no working GPS or ignition reading. Seen
 * on cabs that power up at school-run times, so it does NOT mean "engine off".
 */
async function engineState(apiKey, imei, row) {
  if (!Number(row.acc)) return "off";
  if (Number(row.speed) > 0) return "on";
  const to = Date.parse(row.serverTime);
  try {
    const past = await traqcare(apiKey, "/tracking/past", {
      params: {
        imei,
        from: new Date(to - ENGINE_WINDOW_MS).toISOString(),
        to: new Date(to + 1000).toISOString(),
        fields: "acc",
      },
    });
    return (past.HistoryData || []).some((item) => Number(item.acc) === 1) ? "on" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * True when the camera says it is driving but has sent the same position and
 * speed for at least ten separate minutes. TraqCare then keeps showing "moving"
 * from the last real reading, so only a long unbroken "moving" is worth a look:
 * a healthy cab in traffic turns idle often. A parked cab (speed 0) also repeats
 * its position, which is normal.
 */
async function isGpsStuck(apiKey, imei, row) {
  const movingFor = Date.now() - Date.parse(row.vehicleStatusStart);
  if (!(Number(row.speed) > 0) || !(movingFor >= GPS_STUCK_MINUTES * MINUTE)) return false;
  const to = Date.parse(row.serverTime);
  try {
    const past = await traqcare(apiKey, "/tracking/past", {
      params: {
        imei,
        from: new Date(to - GPS_WINDOW_MS).toISOString(),
        to: new Date(to + 1000).toISOString(),
        fields: "lat,lng,speed",
      },
    });
    const newestFirst = (past.HistoryData || []).sort((a, b) => Date.parse(b.serverTime) - Date.parse(a.serverTime));
    const minutes = new Set();
    for (const item of newestFirst) {
      const same = ["lat", "lng", "speed"].every((field) => Number(item[field]) === Number(row[field]));
      if (!same) break;
      minutes.add(Math.floor(Date.parse(item.serverTime) / MINUTE));
    }
    return minutes.size >= GPS_STUCK_MINUTES;
  } catch {
    return false;
  }
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// ---------------------------------------------------------------- per-cab data

const IST_OFFSET_MS = 5.5 * HOUR;
const MAX_TRACK_POINTS = 400;

/** Today's drive (midnight IST until now): distance, top speed and route. */
async function today(cab) {
  const now = Date.now();
  const midnight = Math.floor((now + IST_OFFSET_MS) / DAY) * DAY - IST_OFFSET_MS;
  const past = await traqcare(cab.apiKey, "/tracking/past", {
    params: {
      imei: cab.imei,
      from: new Date(midnight).toISOString(),
      to: new Date(now).toISOString(),
      fields: "lat,lng,speed,acc,cumulativeDistance",
    },
    timeout: FILES_TIMEOUT_MS,
  });
  const rows = (past.HistoryData || [])
    .filter((row) => row.lat && row.lng)
    .sort((a, b) => Date.parse(a.serverTime) - Date.parse(b.serverTime));
  const odometer = rows.map((row) => numberOrNull(row.cumulativeDistance)).filter((km) => km !== null);
  const step = Math.max(1, Math.ceil(rows.length / MAX_TRACK_POINTS));
  const track = rows.filter((_, index) => index % step === 0 || index === rows.length - 1);
  return {
    distanceKm: odometer.length ? Math.max(0, odometer[odometer.length - 1] - odometer[0]) : 0,
    maxSpeed: rows.reduce((top, row) => Math.max(top, Number(row.speed) || 0), 0),
    firstEngineOn: rows.find((row) => Number(row.acc) === 1)?.serverTime || null,
    track: track.map((row) => [row.lat, row.lng]),
  };
}

async function alerts(cab, input) {
  const range = readRange(input, { maxMs: 7 * DAY, defaultMs: DAY, label: "7 days" });
  const data = await traqcare(cab.apiKey, "/tracking/video/ai-alerts", {
    params: { imei: cab.imei, ...range },
    timeout: FILES_TIMEOUT_MS,
  });
  const list = data.alerts || [];
  return {
    ...range,
    count: list.length,
    alerts: list.map((alert) => {
      const ai = alert.aiData && typeof alert.aiData === "object" ? alert.aiData : {};
      return {
        id: String(alert.alarmNumber || ai.alarmNumber || alert.serverTime),
        // deviceTime is Indian time wrongly marked as UTC, so it is not used.
        time: alert.serverTime,
        type: ai.alarmName || ai.type || null,
        category: ai.category || null,
        level: numberOrNull(ai.alarmLevel ?? ai.level),
        address: alert.address || null,
        lat: numberOrNull(alert.lat),
        lng: numberOrNull(alert.lng),
        speed: numberOrNull(alert.speed),
        evidence: (alert.evidenceUrls || []).filter(isHttpUrl),
      };
    }),
  };
}

async function recordings(cab, input) {
  const range = input.from || input.to ? readRange(input, { maxMs: 366 * DAY, label: "a year" }) : {};
  const data = await traqcare(cab.apiKey, "/tracking/video/recordings", { params: { imei: cab.imei, ...range } });
  return { recordings: (data.recordings || []).filter((clip) => isHttpUrl(clip.url)) };
}

async function files(cab, input) {
  const range = readRange(input, { maxMs: DAY, label: "24 hours" });
  const params = { imei: cab.imei, ...range };
  const channel = Number(input.channel);
  if (Number.isInteger(channel) && channel > 0) params.channel = String(channel);
  const data = await traqcare(cab.apiKey, "/tracking/video/files", { params, timeout: FILES_TIMEOUT_MS });
  return { ...range, files: data.files || [] };
}

async function history(cab, input) {
  const range = readRange(input, { maxMs: DAY, label: "24 hours" });
  const session = await playerSession(cab.apiKey, { imei: cab.imei, mode: "history", autoPlay: true, ...range });
  if (!session.url) throw new ApiError(session.status, session.error);
  const url = new URL(session.url);
  url.searchParams.set("showControls", "true");
  return { url: url.toString(), expiresAt: session.expiresAt };
}

async function upload(cab, input) {
  const fileId = typeof input.fileId === "string" ? input.fileId.trim() : "";
  if (!fileId || fileId.length > 200) throw new ApiError(400, "Pick a file to copy");
  await traqcare(cab.apiKey, "/tracking/video/uploads", {
    body: { imei: cab.imei, fileId },
    timeout: FILES_TIMEOUT_MS,
  });
  return { fileId, status: "pending" };
}

async function stop(cab, input) {
  const mode = input.mode === "playback" ? "playback" : "live";
  const data = await traqcare(cab.apiKey, "/tracking/video/stop", { body: { imei: cab.imei, mode } });
  const results = data.results || [];
  if (results.length && results.every((result) => result.isSuccess === false)) {
    throw new ApiError(502, "The camera did not confirm that it stopped. It may already be offline.");
  }
  return { stopped: true };
}

/** Reads from/to as absolute times, so no account timezone is involved. */
function readRange(input, { maxMs, defaultMs, label }) {
  const to = input.to ? Date.parse(input.to) : defaultMs ? Date.now() : NaN;
  const from = input.from ? Date.parse(input.from) : defaultMs ? to - defaultMs : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw new ApiError(400, "Pick a start and end time");
  if (to <= from) throw new ApiError(400, "The end time must be after the start time");
  if (to - from > maxMs) throw new ApiError(400, `Pick a time range of at most ${label}`);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value);
}

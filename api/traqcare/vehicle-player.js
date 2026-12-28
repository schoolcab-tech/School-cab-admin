const SUPABASE_URL = "https://wusekilmebfbikwspiic.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind1c2VraWxtZWJmYmlrd3NwaWljIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDk5NzA2MDIsImV4cCI6MjA2NTU0NjYwMn0.o12XMiCC7hASm5NiZ6jiqNAyfPa7YGcQvcGeN5aBBi4";

const MAIN_ACCOUNT = "traqcare";
const PARENT_ERROR = "The live camera is not available right now. Please try again in a few minutes.";

export default async function handler(req, res) {
  // The answer holds a personal, expiring player link: no browser or CDN may keep it.
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const driverId = Number(req.query?.driverId);
  const schoolId = req.query?.schoolId ? Number(req.query.schoolId) : null;
  const studentId = req.query?.studentId ? Number(req.query.studentId) : null;
  const result = await vehiclePlayerPayload({
    authorization: req.headers.authorization || "",
    apiKey: process.env.TRAQCARE_API_KEY,
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    driverId,
    schoolId,
    studentId,
  });
  res.status(result.status).json(result.body);
}

export async function vehiclePlayerPayload({
  authorization,
  apiKey,
  serviceKey,
  driverId,
  schoolId,
  studentId,
}) {
  const missingIds = { status: 400, body: { error: "driverId and schoolId are required" } };
  if (!Number.isInteger(driverId) || (schoolId !== null && !Number.isInteger(schoolId))) return missingIds;
  const jwt = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!jwt) return { status: 401, body: { error: "Sign in required" } };

  try {
    const user = await getUser(jwt);
    if (!user) return { status: 401, body: { error: "Sign in required" } };
    const reader = serviceKey || jwt;
    const userJwt = serviceKey ? null : jwt;
    // Admins may open every cab, also one whose driver has no school yet. For
    // everyone else access is per school.
    const admin = await isAdmin({ key: reader, userJwt, userId: user.id });
    if (schoolId === null && !admin) return missingIds;
    const access = admin
      ? "staff"
      : await callerCanWatch({ key: reader, userJwt, userId: user.id, schoolId, studentId, driverId });
    if (!access) return { status: 403, body: { error: "Dashcam access denied" } };
    // Staff watch from the admin panel: always on, with audio.
    const isStaff = access === "staff";
    const drivers = await restGet(
      reader,
      `drivers?select=schools_serving,tracking_source,dashcam_imei,tracking_provider&driver_id=eq.${driverId}`,
      userJwt
    );
    const vehicles = await restGet(
      reader,
      `vehicles?select=tracking_source,dashcam_imei,tracking_provider,parent_dashcam_enabled,parent_dashcam_audio&driver_id=eq.${driverId}&deleted_at=is.null`,
      userJwt
    );
    const driver = drivers[0];
    const device = vehicles[0] || driver;
    if (!driver || device?.tracking_source !== "dashcam" || !device?.dashcam_imei) {
      return { status: 404, body: { error: "This vehicle is not using a dashcam" } };
    }
    const servesSchool = Array.isArray(driver.schools_serving)
      && driver.schools_serving.map(Number).includes(schoolId);
    if (!admin && !servesSchool) return { status: 403, body: { error: "Dashcam access denied" } };

    // Parents need the school switch and this cab's switch, both on.
    if (!isStaff) {
      const school = await restGet(reader, `schools?select=livestream_enabled&school_id=eq.${schoolId}`, userJwt);
      if (!school[0]?.livestream_enabled) {
        return { status: 403, body: { error: "Camera streaming is off for this school" } };
      }
      if (vehicles[0]?.parent_dashcam_enabled !== true) {
        return { status: 403, body: { error: "Live camera isn't available for this cab" } };
      }
    }

    const slug = device.tracking_provider || "traqcare";
    const playerConfig = serviceKey ? await playerConfigFor(serviceKey, slug) : null;
    // Staff always get audio; parents only on cabs where the admin turned it on.
    const audio = isStaff || vehicles[0]?.parent_dashcam_audio === true;
    const sessionKey = playerConfig?.api_key || (slug === "traqcare" ? apiKey : null);
    if (slug !== MAIN_ACCOUNT) {
      return otherAccountPlayer({ playerConfig, sessionKey, imei: device.dashcam_imei, audio });
    }
    const session = sessionKey
      ? await playerSession(sessionKey, { imei: device.dashcam_imei, mode: "live", layout: 2, autoPlay: true })
      : { url: null, status: 503, error: `No API key is saved for the "${slug}" dashcam account, so its cameras cannot be opened` };
    if (session.url) return { status: 200, body: { url: session.url, expiresAt: session.expiresAt, audio } };
    // Account and IMEI problems are for staff to fix; parents get a plain message.
    return { status: session.status, body: { error: isStaff ? session.error : PARENT_ERROR } };
  } catch {
    return { status: 502, body: { error: "Could not open the dashcam player" } };
  }
}

/**
 * Accounts other than the main one (today: traqcare-knavigo) keep the older
 * behaviour: when their API key is missing or cannot open a session, use the
 * account-wide video token.
 */
async function otherAccountPlayer({ playerConfig, sessionKey, imei, audio }) {
  let sessionError = null;
  if (sessionKey) {
    const session = await playerSession(sessionKey, { imei, mode: "live", layout: 2, autoPlay: true });
    if (session.url) return { status: 200, body: { url: session.url, expiresAt: session.expiresAt, audio } };
    sessionError = { status: session.status, body: { error: session.error } };
    // The camera itself is the problem, so the fallback would only show a black frame.
    if ([400, 404, 408].includes(session.status)) return sessionError;
  }
  if (!playerConfig?.video_token) {
    return sessionError || { status: 503, body: { error: "Video token is not stored for this dashcam account" } };
  }
  const playerBase = (playerConfig.player_base_url || "https://video.traqcare.com/").replace(/\/$/, "");
  const url = `${playerBase}/?${new URLSearchParams({
    token: playerConfig.video_token,
    deviceId: imei,
    layout: "2",
    autoPlay: "true",
    wsUrl: playerConfig.ws_url || "wss://ws.traqcare.com",
    apiUrl: (playerConfig.gps_base_url || "https://a1.traqcare.com/v2.12").replace(/\/$/, ""),
  }).toString()}`;
  return { status: 200, body: { url, expiresAt: null, audio } };
}

export async function getUser(jwt) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${jwt}`, apikey: SUPABASE_ANON_KEY },
  });
  if (!response.ok) return null;
  const user = await response.json();
  if (!/^[0-9a-f-]{36}$/i.test(user.id || "")) return null;
  return user;
}

export async function isAdmin({ key, userJwt, userId }) {
  const roles = await restGet(key, `user_roles?select=role&user_id=eq.${userId}`, userJwt);
  return roles[0]?.role === "master_admin" || roles[0]?.role === "admin";
}

/** Returns "staff", "parent", or null when the caller may not watch. */
export async function callerCanWatch({ key, userJwt, userId, schoolId, studentId, driverId }) {
  const roles = await restGet(
    key,
    `user_roles?select=role&user_id=eq.${userId}`,
    userJwt
  );
  const role = roles[0]?.role;
  if (role === "master_admin" || role === "admin") return "staff";
  if (role === "school_admin") {
    const rows = await restGet(
      key,
      `school_admins?select=school_admin_id&user_id=eq.${userId}&school_id=eq.${schoolId}&is_active=eq.true`,
      userJwt
    );
    if (rows.length > 0) return "staff";
  }
  if (role === "sub_admin" || role === "moderator") {
    const flag = await restGet(
      key,
      `schools?select=staff_dashcam_access,moderator_id&school_id=eq.${schoolId}`,
      userJwt
    );
    if (flag[0]?.staff_dashcam_access === true) {
      if (role === "sub_admin") {
        const owners = await restGet(
          key,
          `fleet_owners?select=owner_id&user_id=eq.${userId}&is_active=eq.true`,
          userJwt
        );
        const ownerId = owners[0]?.owner_id;
        if (ownerId != null && Number.isInteger(driverId)) {
          const maps = await restGet(
            key,
            `fleet_cab_mappings?select=mapping_id&owner_id=eq.${ownerId}&driver_id=eq.${driverId}&is_active=eq.true`,
            userJwt
          );
          if (maps.length > 0) return "staff";
        }
      } else {
        const mods = await restGet(
          key,
          `moderators?select=moderator_id&user_id=eq.${userId}&is_active=eq.true`,
          userJwt
        );
        const modId = mods[0]?.moderator_id;
        if (modId != null && Number(flag[0]?.moderator_id) === Number(modId)) return "staff";
      }
    }
  }
  if (!Number.isInteger(studentId)) return null;
  const students = await restGet(
    key,
    `students?select=user_id,school_id&student_id=eq.${studentId}`,
    userJwt
  );
  const isParent = students[0]?.user_id === userId && Number(students[0]?.school_id) === schoolId;
  return isParent ? "parent" : null;
}

export async function playerConfigFor(serviceKey, slug) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/tracking_player_config`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_slug: slug }),
  });
  if (!response.ok) return null;
  return response.json();
}

export async function restGet(key, path, userJwt) {
  const headers = {
    apikey: userJwt ? SUPABASE_ANON_KEY : key,
    Authorization: `Bearer ${userJwt || key}`,
  };
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
  if (!response.ok) return [];
  return response.json();
}

export const TRAQCARE_API = "https://api.traqcare.com";
const SESSION_MINUTES = 120;
const SESSION_TIMEOUT_MS = 10 * 1000;

/** What an admin should read for each way a TraqCare call can fail. */
export function traqcareErrorMessage(status) {
  if (status === 400) return "TraqCare did not accept the request. Check the camera's IMEI in the vehicle form.";
  if (status === 401) return "The dashcam account's API key is invalid or has expired. Ask TraqCare for a new key.";
  if (status === 403) return "The dashcam account's API key does not have video access. Ask TraqCare for a client-level key.";
  if (status === 404) return "This camera is not on the TraqCare account. Check the IMEI in the vehicle form.";
  if (status === 408) return "The camera is not answering. It is offline or the engine is off. Try again when the cab is running.";
  if (status === 429) return "Too many requests to TraqCare. Wait a minute and try again.";
  if (status === 502) return "The camera answered but did not send what we asked for. Try again in a minute.";
  return "TraqCare is not responding. Try again in a minute.";
}

/**
 * Opens a new player session. Its token covers this one camera and expires.
 * Sessions are never reused: a shared link could be expired or already dead for
 * the next viewer. Returns { url, expiresAt } or { url: null, status, error }.
 */
export async function playerSession(apiKey, request) {
  try {
    const response = await fetch(
      `${TRAQCARE_API}/tracking/video/player-session?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, expiresIn: SESSION_MINUTES }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      }
    );
    if (!response.ok) {
      console.error(`player-session failed: ${response.status}`);
      return { url: null, status: response.status, error: traqcareErrorMessage(response.status) };
    }
    const body = await response.json();
    if (typeof body?.playerUrl === "string") {
      return { url: body.playerUrl, expiresAt: body.expiresAt || null };
    }
  } catch (error) {
    // Not the error itself: it can carry the URL, and the URL carries the key.
    console.error(`player-session ${error?.name === "TimeoutError" ? "timed out" : "unreachable"}`);
  }
  return { url: null, status: 502, error: traqcareErrorMessage(503) };
}

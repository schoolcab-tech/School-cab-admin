const SUPABASE_URL = "https://wusekilmebfbikwspiic.supabase.co";
const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Ind1c2VraWxtZWJmYmlrd3NwaWljIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NDk5NzA2MDIsImV4cCI6MjA2NTU0NjYwMn0.o12XMiCC7hASm5NiZ6jiqNAyfPa7YGcQvcGeN5aBBi4";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const driverId = Number(req.query?.driverId);
  const schoolId = Number(req.query?.schoolId);
  const studentId = req.query?.studentId ? Number(req.query.studentId) : null;
  const result = await vehiclePlayerPayload({
    authorization: req.headers.authorization || "",
    token: process.env.TRAQCARE_ACCESS_TOKEN,
    base: process.env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
    serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    driverId,
    schoolId,
    studentId,
  });
  res.status(result.status).json(result.body);
}

export async function vehiclePlayerPayload({
  authorization,
  token,
  base,
  serviceKey,
  driverId,
  schoolId,
  studentId,
}) {
  if (!Number.isInteger(driverId) || !Number.isInteger(schoolId)) {
    return { status: 400, body: { error: "driverId and schoolId are required" } };
  }
  const jwt = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!jwt) return { status: 401, body: { error: "Sign in required" } };

  try {
    const user = await getUser(jwt);
    if (!user) return { status: 401, body: { error: "Sign in required" } };
    const reader = serviceKey || jwt;
    const userJwt = serviceKey ? null : jwt;
    const allowed = await callerCanWatch({
      key: reader,
      userJwt,
      userId: user.id,
      schoolId,
      studentId,
      driverId,
    });
    if (!allowed) return { status: 403, body: { error: "Dashcam access denied" } };

    const school = await restGet(reader, `schools?select=livestream_enabled&school_id=eq.${schoolId}`, userJwt);
    if (!school[0]?.livestream_enabled) {
      return { status: 403, body: { error: "Camera streaming is off for this school" } };
    }
    const drivers = await restGet(
      reader,
      `drivers?select=schools_serving,tracking_source,dashcam_imei,tracking_provider&driver_id=eq.${driverId}`,
      userJwt
    );
    const vehicles = await restGet(
      reader,
      `vehicles?select=tracking_source,dashcam_imei,tracking_provider&driver_id=eq.${driverId}&deleted_at=is.null`,
      userJwt
    );
    const driver = drivers[0];
    const device = vehicles[0] || driver;
    if (!driver || device?.tracking_source !== "dashcam" || !device?.dashcam_imei) {
      return { status: 404, body: { error: "This vehicle is not using a dashcam" } };
    }
    const servesSchool = Array.isArray(driver.schools_serving)
      && driver.schools_serving.map(Number).includes(schoolId);
    if (!servesSchool) return { status: 403, body: { error: "Dashcam access denied" } };

    const slug = device.tracking_provider || "traqcare";
    const playerConfig = serviceKey ? await playerConfigFor(serviceKey, slug) : null;
    const videoToken = playerConfig?.video_token || (slug === "traqcare" ? token : null);
    if (!videoToken) {
      return { status: 503, body: { error: "Video token is not stored for this dashcam account" } };
    }
    const apiUrl = (playerConfig?.gps_base_url || base).replace(/\/$/, "");
    const playerBase = (playerConfig?.player_base_url || "https://video.traqcare.com/").replace(/\/$/, "");
    const url = `${playerBase}/?${new URLSearchParams({
      token: videoToken,
      deviceId: device.dashcam_imei,
      layout: "2",
      autoPlay: "true",
      wsUrl: playerConfig?.ws_url || "wss://ws.traqcare.com",
      apiUrl,
    }).toString()}`;
    return { status: 200, body: { url } };
  } catch {
    return { status: 502, body: { error: "Could not open the dashcam player" } };
  }
}

async function getUser(jwt) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${jwt}`, apikey: SUPABASE_ANON_KEY },
  });
  if (!response.ok) return null;
  const user = await response.json();
  if (!/^[0-9a-f-]{36}$/i.test(user.id || "")) return null;
  return user;
}

async function callerCanWatch({ key, userJwt, userId, schoolId, studentId, driverId }) {
  const roles = await restGet(
    key,
    `user_roles?select=role&user_id=eq.${userId}`,
    userJwt
  );
  const role = roles[0]?.role;
  if (role === "master_admin" || role === "admin") return true;
  if (role === "school_admin") {
    const rows = await restGet(
      key,
      `school_admins?select=school_admin_id&user_id=eq.${userId}&school_id=eq.${schoolId}&is_active=eq.true`,
      userJwt
    );
    if (rows.length > 0) return true;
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
          if (maps.length > 0) return true;
        }
      } else {
        const mods = await restGet(
          key,
          `moderators?select=moderator_id&user_id=eq.${userId}&is_active=eq.true`,
          userJwt
        );
        const modId = mods[0]?.moderator_id;
        if (modId != null && Number(flag[0]?.moderator_id) === Number(modId)) return true;
      }
    }
  }
  if (!Number.isInteger(studentId)) return false;
  const students = await restGet(
    key,
    `students?select=user_id,school_id&student_id=eq.${studentId}`,
    userJwt
  );
  return students[0]?.user_id === userId && Number(students[0]?.school_id) === schoolId;
}

async function playerConfigFor(serviceKey, slug) {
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

async function restGet(key, path, userJwt) {
  const headers = {
    apikey: userJwt ? SUPABASE_ANON_KEY : key,
    Authorization: `Bearer ${userJwt || key}`,
  };
  const response = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
  if (!response.ok) return [];
  return response.json();
}

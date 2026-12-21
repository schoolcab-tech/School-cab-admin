import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET" && req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const fallbackToken = Deno.env.get("TRAQCARE_ACCESS_TOKEN");
  const fallbackApiKey = Deno.env.get("TRAQCARE_API_KEY");
  const fallbackBase = (Deno.env.get("TRAQCARE_BASE_URL") || "https://a1.traqcare.com/v2.12").replace(/\/$/, "");

  const jwt = req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "").trim();
  if (!jwt) return jsonResponse({ error: "Sign in required" }, 401);

  const url = new URL(req.url);
  let driverId = Number(url.searchParams.get("driverId"));
  let schoolId = Number(url.searchParams.get("schoolId"));
  let studentId = url.searchParams.get("studentId") ? Number(url.searchParams.get("studentId")) : null;
  if (req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    driverId = Number(body.driverId);
    schoolId = Number(body.schoolId);
    studentId = body.studentId != null ? Number(body.studentId) : null;
  }
  if (!Number.isInteger(driverId) || !Number.isInteger(schoolId)) {
    return jsonResponse({ error: "driverId and schoolId are required" }, 400);
  }

  const userClient = createClient(supabaseUrl, anonKey);
  const admin = createClient(supabaseUrl, serviceKey);
  const { data: userData, error: userError } = await userClient.auth.getUser(jwt);
  if (userError || !userData.user) return jsonResponse({ error: "Sign in required" }, 401);
  const userId = userData.user.id;

  const { data: roles } = await admin.from("user_roles").select("role").eq("user_id", userId);
  const role = roles?.[0]?.role;
  let allowed = role === "master_admin" || role === "admin";
  if (!allowed && role === "school_admin") {
    const { data: admins } = await admin
      .from("school_admins")
      .select("school_admin_id")
      .eq("user_id", userId)
      .eq("school_id", schoolId)
      .eq("is_active", true);
    allowed = Boolean(admins?.length);
  }
  if (!allowed && (role === "sub_admin" || role === "moderator")) {
    const { data: flag } = await admin
      .from("schools")
      .select("staff_dashcam_access, moderator_id")
      .eq("school_id", schoolId)
      .maybeSingle();
    if (flag?.staff_dashcam_access === true) {
      if (role === "sub_admin") {
        const { data: owner } = await admin
          .from("fleet_owners")
          .select("owner_id")
          .eq("user_id", userId)
          .eq("is_active", true)
          .maybeSingle();
        if (owner?.owner_id != null) {
          const { data: maps } = await admin
            .from("fleet_cab_mappings")
            .select("mapping_id")
            .eq("owner_id", owner.owner_id)
            .eq("driver_id", driverId)
            .eq("is_active", true);
          allowed = Boolean(maps?.length);
        }
      } else {
        const { data: mod } = await admin
          .from("moderators")
          .select("moderator_id")
          .eq("user_id", userId)
          .eq("is_active", true)
          .maybeSingle();
        allowed = mod?.moderator_id != null && Number(flag.moderator_id) === Number(mod.moderator_id);
      }
    }
  }
  // Everyone allowed above is staff watching from the admin panel: always on, with audio.
  const isStaff = allowed;
  if (!allowed && Number.isInteger(studentId)) {
    const { data: student } = await admin
      .from("students")
      .select("user_id, school_id")
      .eq("student_id", studentId)
      .maybeSingle();
    allowed = student?.user_id === userId && Number(student.school_id) === schoolId;
  }
  if (!allowed) return jsonResponse({ error: "Dashcam access denied" }, 403);

  const { data: driver } = await admin
    .from("drivers")
    .select("schools_serving, tracking_source, dashcam_imei, tracking_provider")
    .eq("driver_id", driverId)
    .maybeSingle();
  const { data: vehicle, error: vehicleError } = await admin
    .from("vehicles")
    .select("tracking_source, dashcam_imei, tracking_provider, parent_dashcam_enabled, parent_dashcam_audio")
    .eq("driver_id", driverId)
    .is("deleted_at", null)
    .maybeSingle();
  const device = !vehicleError && vehicle ? vehicle : driver;
  const trackingSource = device?.tracking_source;
  const imei = device?.dashcam_imei;
  const provider = device?.tracking_provider;
  if (!driver || trackingSource !== "dashcam" || !imei) {
    return jsonResponse({ error: "This vehicle is not using a dashcam" }, 404);
  }
  const serves = Array.isArray(driver.schools_serving) && driver.schools_serving.map(Number).includes(schoolId);
  if (!serves) return jsonResponse({ error: "Dashcam access denied" }, 403);

  // Parents need the school switch and this cab's switch, both on.
  if (!isStaff) {
    const { data: school } = await admin
      .from("schools")
      .select("livestream_enabled")
      .eq("school_id", schoolId)
      .maybeSingle();
    if (!school?.livestream_enabled) {
      return jsonResponse({ error: "Camera streaming is off for this school" }, 403);
    }
    if (vehicleError || vehicle?.parent_dashcam_enabled !== true) {
      return jsonResponse({ error: "Live camera isn't available for this cab" }, 403);
    }
  }

  const slug = provider || "traqcare";
  const { data: playerConfig } = await admin.rpc("tracking_player_config", { p_slug: slug });
  const apiKey = playerConfig?.api_key || (slug === "traqcare" ? fallbackApiKey : null);
  // Staff always get audio; parents only on cabs where the admin turned it on.
  const audio = isStaff || (!vehicleError && vehicle?.parent_dashcam_audio === true);

  // Preferred: a player session from the TraqCare API. The token in it is for
  // this cab only and expires, so it is safe to hand to a parent's phone.
  if (apiKey) {
    const sessionUrl = await playerSessionUrl(slug, apiKey, imei);
    if (sessionUrl) return jsonResponse({ url: sessionUrl, audio });
  }

  // Fallback while the API key is not set up: the account-wide video token.
  const token = playerConfig?.video_token || (slug === "traqcare" ? fallbackToken : null);
  const base = (playerConfig?.gps_base_url || fallbackBase).replace(/\/$/, "");
  const playerBase = (playerConfig?.player_base_url || "https://video.traqcare.com/").replace(/\/$/, "");
  const wsUrl = playerConfig?.ws_url || "wss://ws.traqcare.com";
  if (!token) {
    return jsonResponse({ error: "Video token is not stored for this dashcam account" }, 503);
  }

  const playerUrl = `${playerBase}/?${new URLSearchParams({
    token,
    deviceId: imei,
    layout: "2",
    autoPlay: "true",
    wsUrl,
    apiUrl: base,
  }).toString()}`;
  return jsonResponse({ url: playerUrl, audio });
});

const TRAQCARE_API = "https://api.traqcare.com";
const SESSION_MINUTES = 120;
// Sessions last 2 hours and are reused while at least 1 hour is left, so every
// viewer gets an hour or more, and a bus full of parents opening the camera
// stays well under the limit of 120 sessions a minute.
const REUSE_MARGIN_MS = 60 * 60 * 1000;
const sessionCache = new Map<string, { url: string; expiresAt: number }>();

async function playerSessionUrl(slug: string, apiKey: string, imei: string): Promise<string | null> {
  const cacheKey = `${slug}:${imei}`;
  const cached = sessionCache.get(cacheKey);
  if (cached && cached.expiresAt - REUSE_MARGIN_MS > Date.now()) return cached.url;
  try {
    const response = await fetch(
      `${TRAQCARE_API}/tracking/video/player-session?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imei, mode: "live", layout: 2, autoPlay: true, expiresIn: SESSION_MINUTES }),
      },
    );
    if (!response.ok) {
      console.error(`player-session failed for ${slug}: ${response.status}`);
      return null;
    }
    const body = await response.json();
    if (typeof body?.playerUrl !== "string") return null;
    const expiresAt = Date.parse(body.expiresAt) || Date.now() + SESSION_MINUTES * 60 * 1000;
    sessionCache.set(cacheKey, { url: body.playerUrl, expiresAt });
    return body.playerUrl;
  } catch (error) {
    console.error("player-session error", error);
    return null;
  }
}

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    // Answers hold a personal, expiring player link: nothing may keep a copy.
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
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
  const fallbackApiKey = Deno.env.get("TRAQCARE_API_KEY");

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

  // A player session from the TraqCare API. The token in it is for this cab only
  // and expires, so it is safe to hand to a parent's phone.
  const session: PlayerSession = apiKey
    ? await openPlayerSession(slug, apiKey, imei)
    : { status: 503, error: `No API key is saved for the "${slug}" dashcam account, so its cameras cannot be opened` };
  // Counts parent views for the App insights page. Never blocks the video.
  const recordParentView = async (ok: boolean) => {
    if (isStaff) return;
    try {
      const { error } = await admin
        .rpc("parent_app_record_event", {
          p_user_id: userId,
          p_event: "dashcam_stream",
          p_driver_id: driverId,
          p_student_id: studentId,
          p_ok: ok,
        })
        .abortSignal(AbortSignal.timeout(1500));
      if (error) console.warn("parent view not recorded:", error.message);
    } catch (error) {
      console.warn("parent view not recorded:", error instanceof Error ? error.name : "unknown");
    }
  };

  if ("url" in session) {
    await recordParentView(true);
    return jsonResponse({ url: session.url, audio });
  }

  // Accounts other than the main one (today: traqcare-knavigo) keep the older
  // behaviour: fall back to the account-wide video token.
  if (slug !== MAIN_ACCOUNT) {
    const token = playerConfig?.video_token;
    if (!token) {
      await recordParentView(false);
      return jsonResponse({ error: "Video token is not stored for this dashcam account" }, 503);
    }
    const playerBase = (playerConfig.player_base_url || "https://video.traqcare.com/").replace(/\/$/, "");
    const playerUrl = `${playerBase}/?${new URLSearchParams({
      token,
      deviceId: imei,
      layout: "2",
      autoPlay: "true",
      wsUrl: playerConfig.ws_url || "wss://ws.traqcare.com",
      apiUrl: (playerConfig.gps_base_url || "https://a1.traqcare.com/v2.12").replace(/\/$/, ""),
    }).toString()}`;
    await recordParentView(true);
    return jsonResponse({ url: playerUrl, audio });
  }

  await recordParentView(false);
  // Account and IMEI problems are for staff to fix; parents get a plain message.
  return jsonResponse({ error: isStaff ? session.error : PARENT_ERROR }, session.status);
});

const TRAQCARE_API = "https://api.traqcare.com";
const SESSION_MINUTES = 120;
const SESSION_TIMEOUT_MS = 10 * 1000;
const MAIN_ACCOUNT = "traqcare";
const PARENT_ERROR = "The live camera is not available right now. Please try again in a few minutes.";

type PlayerSession = { url: string } | { status: number; error: string };

/** The same wording as traqcareErrorMessage in api/traqcare/vehicle-player.js. */
function traqcareErrorMessage(status: number) {
  if (status === 400) return "TraqCare did not accept the request. Check the camera's IMEI in the vehicle form.";
  if (status === 401) return "The dashcam account's API key is invalid or has expired. Ask TraqCare for a new key.";
  if (status === 403) return "The dashcam account's API key does not have video access. Ask TraqCare for a client-level key.";
  if (status === 404) return "This camera is not on the TraqCare account. Check the IMEI in the vehicle form.";
  if (status === 408) return "The camera is not answering. It is offline or the engine is off. Try again when the cab is running.";
  if (status === 429) return "Too many requests to TraqCare. Wait a minute and try again.";
  return "TraqCare is not responding. Try again in a minute.";
}

/**
 * Opens a new player session on every call. Links are never reused: a shared
 * one could be expired or already dead for the next viewer.
 */
async function openPlayerSession(slug: string, apiKey: string, imei: string): Promise<PlayerSession> {
  try {
    const response = await fetch(
      `${TRAQCARE_API}/tracking/video/player-session?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imei, mode: "live", layout: 2, autoPlay: true, expiresIn: SESSION_MINUTES }),
        signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      console.error(`player-session failed for ${slug}: ${response.status}`);
      return { status: response.status, error: traqcareErrorMessage(response.status) };
    }
    const body = await response.json();
    if (typeof body?.playerUrl === "string") return { url: body.playerUrl };
  } catch (error) {
    // Name only: a fetch error can carry the URL, and the URL carries the key.
    console.error("player-session error", error instanceof Error ? error.name : "unknown");
  }
  return { status: 502, error: traqcareErrorMessage(502) };
}

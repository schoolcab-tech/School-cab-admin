import { createClient } from "npm:@supabase/supabase-js@2.49.1";
import { istStamp, pushNoteToTelecrm } from "../_shared/telecrm.ts";

// Sends one website enquiry (schoolcab.in/contact) to TeleCRM. Called by the database
// trigger website_enquiry_telecrm with { id } and the x-enquiry-secret header.
// The lead is matched on phone, or created; every field goes in the timeline note.
// Uses the same TELECRM_* secrets as the parent calling functions.

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function safeEqual(a: string, b: string) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Same as the website form. Older cached copies of the form send the number as typed.
function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, "").replace(/^(?:0091|91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply({ error: "method_not_allowed" }, 405);

  const { data: secret } = await admin.rpc("website_enquiry_secret");
  if (!secret || !safeEqual(req.headers.get("x-enquiry-secret") ?? "", String(secret))) {
    return reply({ error: "unauthorized" }, 401);
  }

  const { id } = await req.json().catch(() => ({ id: null }));
  if (!id) return reply({ error: "missing id" }, 400);

  const { data: row, error } = await admin
    .from("website_contact_form_response")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) return reply({ error: error.message }, 500);
  if (!row) return reply({ error: "not_found" }, 404);
  if (row.telecrm_pushed_at) return reply({ ok: true, already_pushed: true });

  const phone = normalizePhone(String(row.phone_number ?? ""));
  const at = new Date(row.created_at ?? Date.now());
  const text = [
    `Website enquiry · ${istStamp(at)} IST`,
    `Parent: ${row.full_name}`,
    `Phone: ${phone ?? row.phone_number}`,
    row.email ? `Email: ${row.email}` : null,
    row.address ? `Address: ${row.address}` : null,
    row.school ? `School: ${row.school}` : null,
    row.message ? `Message: ${row.message}` : null,
  ].filter(Boolean).join("\n");

  const result: Record<string, unknown> = phone
    ? await pushNoteToTelecrm({ phone, name: row.full_name || null, at, text })
    : { pushed: false, reason: "invalid phone number" };

  const { error: saveError } = await admin
    .from("website_contact_form_response")
    .update(
      result.pushed
        ? { telecrm_pushed_at: new Date().toISOString(), telecrm_error: null }
        : { telecrm_error: String(result.error ?? result.reason ?? JSON.stringify(result)).slice(0, 500) },
    )
    .eq("id", id);
  if (saveError) console.error("Could not save TeleCRM status", id, saveError.message);

  return reply({ ok: Boolean(result.pushed), result });
});

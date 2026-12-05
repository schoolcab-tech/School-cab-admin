export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  const result = await dashcamLivePayload({
    key: process.env.TRAQCARE_API_KEY,
    imei: process.env.TRAQCARE_IMEI || "124082278812",
    base: process.env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
  });
  res.status(result.status).json(result.body);
}

export async function dashcamLivePayload({ key, imei, base }) {
  if (!key) return { status: 503, body: { error: "TRAQCARE_API_KEY is not set" } };
  try {
    const upstream = await fetch(
      `${base.replace(/\/$/, "")}/tracking/live?key=${encodeURIComponent(key)}`,
      { headers: { Accept: "application/json" } }
    );
    const body = await upstream.json().catch(() => ({}));
    if (!upstream.ok) {
      return { status: upstream.status, body: { error: body.message || "Traqcare request failed" } };
    }
    const row = (body.data || []).find((item) => String(item.deviceId) === String(imei));
    return { status: 200, body: { trackingData: row ? [row] : [] } };
  } catch {
    return { status: 502, body: { error: "Traqcare request failed" } };
  }
}

// WhatsApp template sends used by parent-calling-webhook and parent-calling-dialer.

export type WhatsAppSend =
  | { sent: true; to: string; messageId: string; template: string }
  | { sent: false; reason: string };

function templateNotReady(reason: string): boolean {
  const text = reason.toLowerCase();
  return text.includes("template") &&
    (text.includes("not exist") || text.includes("not approved") ||
      text.includes("pending") || text.includes("paused") ||
      text.includes("disabled"));
}

export async function sendTemplate(
  to: string,
  name: string,
  buttonParam: string | null,
): Promise<WhatsAppSend> {
  const token = Deno.env.get("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = Deno.env.get("WHATSAPP_PHONE_NUMBER_ID");
  if (!token || !phoneNumberId) {
    return { sent: false, reason: "whatsapp_not_configured" };
  }
  const template: Record<string, unknown> = {
    name,
    language: { code: "en_US" },
  };
  if (buttonParam) {
    template.components = [
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: buttonParam }],
      },
    ];
  }
  try {
    const res = await fetch(
      `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to,
          type: "template",
          template,
        }),
      },
    );
    const body = await res.json().catch(() => ({})) as {
      error?: { message?: string };
      messages?: Array<{ id?: string }>;
    };
    if (!res.ok) {
      console.error("WhatsApp send failed", name, res.status, body);
      return { sent: false, reason: body.error?.message ?? `HTTP ${res.status}` };
    }
    return {
      sent: true,
      to,
      template: name,
      messageId: String(body.messages?.[0]?.id ?? ""),
    };
  } catch (err) {
    console.error("WhatsApp send error", name, err);
    return { sent: false, reason: "whatsapp_request_failed" };
  }
}

export async function sendPaymentLink(to: string): Promise<WhatsAppSend> {
  // Static Razorpay button. No suffix. Falls back while Meta review is pending.
  const direct = await sendTemplate(to, "payment_link_direct", null);
  if (direct.sent || !templateNotReady(direct.reason)) return direct;
  const button = Deno.env.get("WHATSAPP_TEMPLATE_BUTTON_PARAM") || "click";
  return sendTemplate(to, "payment_link", button);
}

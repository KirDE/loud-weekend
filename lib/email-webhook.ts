import { webhookUrl } from "./notification-providers.ts";

export type Email = { kind: string; to: string; subject: string; text: string };

/** Hand one mail to the configured relay. The relay sends a mail with a known key only once. */
export async function sendEmail(email: Email, idempotencyKey: string, request = fetch) {
  const provider = webhookUrl(process.env.EMAIL_WEBHOOK_URL);
  if (!provider) throw new Error("Email provider is not configured");
  const response = await request(provider, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(email),
  });
  if (!response.ok) throw new Error(`Email provider returned ${response.status}`);
}

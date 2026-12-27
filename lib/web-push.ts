import { createECDH, createHash, hkdfSync } from "node:crypto";
import { generateRequestDetails } from "web-push";
import { z } from "zod";
import { SITE_ORIGIN } from "./public-url.ts";

/** The push services of Chrome, Firefox, Safari and Edge, ".x" for any host below x. No other one gets a request. */
const pushServices = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];
const base64url = (bytes: number) =>
  z
    .string()
    .max(100)
    .refine((value) => Buffer.from(value, "base64url").length === bytes);

export const pushSubscription = z.object({
  endpoint: z
    .string()
    .max(2048)
    .refine((value) => {
      const url = URL.parse(value);
      return (
        url?.protocol === "https:" &&
        !url.port &&
        !url.username &&
        !url.password &&
        pushServices.some((host) =>
          host.startsWith(".") ? url.hostname.endsWith(host) : url.hostname === host,
        )
      );
    }),
  keys: z.object({ p256dh: base64url(65), auth: base64url(16) }),
});

/**
 * The key pair that identifies this site to the push services. It is derived, so there is no other secret to store,
 * and it changes only with AUTH_SECRET. Every browser has to subscribe again after that.
 */
export function webPushKeys() {
  const secret = process.env.AUTH_SECRET;
  if (!secret || secret.length < 32) return undefined;
  const privateKey = Buffer.from(hkdfSync("sha256", secret, "", "web-push-vapid-v1", 32));
  const pair = createECDH("prime256v1");
  pair.setPrivateKey(privateKey);
  return {
    publicKey: pair.getPublicKey().toString("base64url"),
    privateKey: privateKey.toString("base64url"),
  };
}

/** The encrypted request for one browser, or undefined when its stored address or keys are not usable. */
export function webPushRequest(
  keys: NonNullable<ReturnType<typeof webPushKeys>>,
  stored: { endpoint: string; metadata: unknown },
  message: {
    id: string;
    title: string;
    body: string;
    url?: string;
    settings: { label: string; url: string };
  },
) {
  const subscription = pushSubscription.safeParse({
    ...(stored.metadata as object | null),
    endpoint: stored.endpoint,
  });
  if (!subscription.success) return undefined;
  const { endpoint, headers, body } = generateRequestDetails(
    subscription.data,
    JSON.stringify(message),
    {
      vapidDetails: { subject: SITE_ORIGIN, ...keys },
      TTL: 7 * 24 * 3600,
      // The push service keeps only the last message with a topic, so a repeated one is not shown twice.
      topic: createHash("sha256").update(message.id).digest("base64url").slice(0, 32),
    },
  );
  return { endpoint, headers: headers as Record<string, string>, body: new Uint8Array(body!) };
}

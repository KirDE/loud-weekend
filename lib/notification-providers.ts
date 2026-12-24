import { NotificationChannel } from "@prisma/client";

export type NotificationProviderState = Record<NotificationChannel, boolean>;

/** A relay URL that `fetch` accepts. A malformed URL or one with a user name or password is not usable. */
export function webhookUrl(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  const usable = url && /^https?:$/.test(url.protocol) && !url.username && !url.password;
  return usable ? value : undefined;
}

export function notificationProviderState(): NotificationProviderState {
  return {
    EMAIL: Boolean(webhookUrl(process.env.EMAIL_WEBHOOK_URL)),
    TELEGRAM: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    WEB_PUSH: Boolean(
      webhookUrl(process.env.WEB_PUSH_WEBHOOK_URL) && process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_KEY,
    ),
  };
}

export function notificationDeliveryReady(providers = notificationProviderState()) {
  return Object.values(providers).some(Boolean);
}

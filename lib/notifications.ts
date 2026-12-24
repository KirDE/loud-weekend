import { setTimeout as sleep } from "node:timers/promises";
import {
  NotificationChannel,
  NotificationEventType,
  NotificationFrequency,
  NotificationStatus,
  Prisma,
  type NotificationEvent,
  type NotificationSubscription,
} from "@prisma/client";
import { db } from "./db.ts";
import { telegramBot, webhookUrl } from "./notification-providers.ts";
import { ProviderError, retryPlan } from "./notification-retry.ts";
import { nextDigest } from "./notification-schedule.ts";

export const eventTypes = Object.values(NotificationEventType);
export const channels = Object.values(NotificationChannel);
export const frequencies = Object.values(NotificationFrequency);
export type DetectedChange = {
  dedupeKey: string;
  festivalId: string;
  artistId?: string;
  type: NotificationEventType;
  title: string;
  message: string;
  url?: string;
  occurredAt: Date;
  payload?: Prisma.InputJsonValue;
};

/** Key prefix of a user's own channel test, which needs no alert preference. */
export const channelTestKey = (userId: string) => `user-test:${userId}:`;

/** A Telegram chat counts only after it confirmed itself with a one-time code. */
export const subscriptionActive = (
  item: Pick<NotificationSubscription, "channel" | "enabled" | "confirmedAt">,
) => item.enabled && (item.channel !== NotificationChannel.TELEGRAM || item.confirmedAt !== null);

/** Rows `p` that follow an event. Settings store a festival slug, events carry `slug:year`. */
function followers(event: Pick<NotificationEvent, "artistId" | "festivalId" | "type">) {
  if (event.artistId)
    return {
      table: Prisma.sql`"ArtistWatch"`,
      scope: Prisma.sql`p."artistId" = ${event.artistId}`,
    };
  const slug = event.festivalId.replace(/:\d{4}$/, "");
  return {
    table: Prisma.sql`"NotificationPreference"`,
    scope: Prisma.sql`p."eventType" = ${event.type}::"NotificationEventType"
      AND (p."festivalId" IN (${event.festivalId}, ${slug}) OR p."festivalId" IS NULL)`,
  };
}

export async function recordChange(
  change: DetectedChange,
  client: typeof db | Prisma.TransactionClient = db,
  subscriptionCutoff?: { outboxId: string },
): Promise<NotificationEvent> {
  if (client === db) return db.$transaction((tx) => recordChange(change, tx, subscriptionCutoff));
  const created = await client.notificationEvent.createMany({
    data: [change],
    skipDuplicates: true,
  });
  const event = await client.notificationEvent.findUniqueOrThrow({
    where: { dedupeKey: change.dedupeKey },
  });
  // No retrospective fan-out to people who followed after the publication.
  if (!created.count) return event;
  // Compare full PostgreSQL precision in one snapshot; JS Date would truncate microseconds.
  const cutoff = subscriptionCutoff
    ? Prisma.sql`(SELECT "createdAt" FROM "IngestionNotificationOutbox" WHERE id = ${subscriptionCutoff.outboxId})`
    : Prisma.sql`(SELECT "createdAt" FROM "NotificationEvent" WHERE id = ${event.id})`;
  type EligiblePreference = {
    userId: string;
    festivalId: string | null;
    channel: NotificationChannel;
    frequency: NotificationFrequency;
    emailVerifiedAt: Date | null;
  };
  const { table, scope } = followers(event);
  const festivalScope = event.artistId ? Prisma.sql`NULL::text` : Prisma.sql`p."festivalId"`;
  const preferences = await client.$queryRaw<EligiblePreference[]>(Prisma.sql`
    SELECT p."userId", p.channel, p.frequency, ${festivalScope} AS "festivalId", u."emailVerifiedAt"
    FROM ${table} p JOIN "User" u ON u.id = p."userId"
    WHERE p.enabled AND ${scope} AND p."activatedAt" <= ${cutoff}
  `);
  const effectivePreferences = new Map<string, (typeof preferences)[number]>();
  for (const preference of preferences) {
    if (preference.channel === NotificationChannel.EMAIL && !preference.emailVerifiedAt) continue;
    const key = `${preference.userId}:${preference.channel}`;
    const current = effectivePreferences.get(key);
    // Each narrower scope extends the wider one: all festivals (null), slug, slug:year.
    if (!current || (current.festivalId?.length ?? 0) < (preference.festivalId?.length ?? 0))
      effectivePreferences.set(key, preference);
  }
  await client.notificationDelivery.createMany({
    data: [...effectivePreferences.values()].map((p) => ({
      eventId: event.id,
      userId: p.userId,
      channel: p.channel,
      frequency: p.frequency,
      nextAttemptAt:
        p.frequency === NotificationFrequency.IMMEDIATE ? new Date() : nextDigest(p.frequency),
    })),
    skipDuplicates: true,
  });
  return event;
}

async function send(
  deliveryId: string,
  channel: NotificationChannel,
  endpoint: string,
  title: string,
  message: string,
  url?: string,
) {
  const headers = { "content-type": "application/json", "idempotency-key": deliveryId };
  const signal = AbortSignal.timeout(10_000);
  if (channel === NotificationChannel.EMAIL) {
    const provider = webhookUrl(process.env.EMAIL_WEBHOOK_URL);
    if (!provider) throw new ProviderError("Email provider is not configured");
    return fetch(provider, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        deliveryId,
        to: endpoint,
        subject: title,
        text: `${message}${url ? `\n${url}` : ""}`,
      }),
    });
  }
  if (channel === NotificationChannel.TELEGRAM) {
    const bot = telegramBot();
    if (!bot) throw new ProviderError("Telegram provider is not configured");
    return fetch(`https://api.telegram.org/bot${bot.token}/sendMessage`, {
      method: "POST",
      headers,
      signal,
      body: JSON.stringify({
        chat_id: endpoint,
        text: `${title}\n${message}${url ? `\n${url}` : ""}`,
      }),
    });
  }
  const provider = webhookUrl(process.env.WEB_PUSH_WEBHOOK_URL);
  if (!provider) throw new ProviderError("Web push provider is not configured");
  return fetch(provider, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({ deliveryId, endpoint, title, body: message, url }),
  });
}

async function dispatchChannel(
  channel: NotificationChannel,
  frequency: NotificationFrequency | undefined,
  limit: number,
) {
  const claimToken = crypto.randomUUID();
  const boundedLimit = Math.min(limit, 500);
  // These columns hold UTC without a zone; a bare NOW() would use the session's zone.
  const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
  await db.$executeRaw`
    WITH due AS (
      SELECT id FROM "NotificationDelivery"
      WHERE ((status = 'PENDING' AND "nextAttemptAt" <= ${now}) OR (status
= 'CLAIMED' AND "claimedAt" < ${now} - INTERVAL '15 minutes'))
      ${frequency ? Prisma.sql`AND frequency = ${frequency}::"NotificationFrequency"` : Prisma.empty}
      AND channel = ${channel}::"NotificationChannel"
      ORDER BY "createdAt" ASC FOR UPDATE SKIP LOCKED LIMIT ${boundedLimit}
    )
    UPDATE "NotificationDelivery" AS delivery
    SET status = 'CLAIMED', "claimedAt" = ${now}, "claimToken" = ${claimToken}, "updatedAt" = ${now}
    FROM due WHERE delivery.id = due.id
  `;
  const deliveries = await db.notificationDelivery.findMany({
    where: { claimToken, status: NotificationStatus.CLAIMED },
    include: {
      event: true,
      user: { select: { email: true, emailVerifiedAt: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const results: { id: string; status: string }[] = [];
  let pauseUntil: Date | undefined;
  // Finish before dispatch-production.sh gives up after 240 seconds, even when a provider is silent.
  const stopAt = Date.now() + 200_000;
  for (const delivery of deliveries) {
    if (pauseUntil && pauseUntil.getTime() < stopAt) {
      // An ordinary rate limit must not cost the rest of the batch a whole timer interval.
      await sleep(pauseUntil.getTime() - Date.now());
      pauseUntil = undefined;
    }
    if (pauseUntil || Date.now() >= stopAt) break;
    if (delivery.channel === NotificationChannel.EMAIL && !delivery.user.emailVerifiedAt) {
      await db.notificationDelivery.updateMany({
        where: { id: delivery.id, claimToken },
        data: {
          status: NotificationStatus.SKIPPED,
          claimToken: null,
          claimedAt: null,
          lastError: "Email address is not verified",
        },
      });
      results.push({ id: delivery.id, status: "skipped" });
      continue;
    }
    if (!delivery.event.dedupeKey.startsWith(channelTestKey(delivery.userId))) {
      const { table, scope } = followers(delivery.event);
      const [follower] = await db.$queryRaw<Array<{ present: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM ${table} p JOIN "NotificationEvent" e ON e.id = ${delivery.eventId}
          WHERE p."userId" = ${delivery.userId} AND p.channel = ${delivery.channel}::"NotificationChannel"
            AND ${scope} AND p.enabled AND p."activatedAt" <= e."createdAt"
        ) AS present
      `;
      if (!follower?.present) {
        const skipped = await db.notificationDelivery.updateMany({
          where: { id: delivery.id, claimToken },
          data: {
            status: NotificationStatus.SKIPPED,
            claimToken: null,
            claimedAt: null,
            lastError: delivery.event.artistId
              ? "Artist watch is no longer enabled"
              : "Festival alert is no longer enabled",
          },
        });
        // An erased account takes both its preferences and this delivery with it.
        if (skipped.count) results.push({ id: delivery.id, status: "skipped" });
        continue;
      }
    }
    // Loaded with the batch, every message would carry its own copy of all rows of its user.
    const subscription =
      delivery.channel === NotificationChannel.EMAIL
        ? { id: undefined, endpoint: delivery.user.email }
        : await db.notificationSubscription.findFirst({
            where: {
              userId: delivery.userId,
              channel: delivery.channel,
              enabled: true,
              ...(delivery.channel === NotificationChannel.TELEGRAM && {
                confirmedAt: { not: null },
              }),
            },
            orderBy: { updatedAt: "desc" },
            select: { id: true, endpoint: true },
          });
    const endpoint = subscription?.endpoint;
    if (!endpoint) {
      await db.notificationDelivery.updateMany({
        where: { id: delivery.id, claimToken },
        data: {
          status: NotificationStatus.SKIPPED,
          claimToken: null,
          claimedAt: null,
          lastError: "No active channel subscription",
        },
      });
      results.push({ id: delivery.id, status: "skipped" });
      continue;
    }
    try {
      // A claim or a chat can disappear between loading the batch and reaching this recipient.
      const current = await db.notificationDelivery.findFirst({
        where: {
          id: delivery.id,
          claimToken,
          status: NotificationStatus.CLAIMED,
          user:
            subscription?.id === undefined
              ? undefined
              : {
                  notificationSubscriptions: { some: { id: subscription.id, enabled: true } },
                },
        },
        select: { id: true },
      });
      if (!current) continue;
      const response = await send(
        delivery.id,
        delivery.channel,
        endpoint,
        delivery.event.title,
        delivery.event.message,
        delivery.event.url ?? undefined,
      );
      if (!response.ok) throw new ProviderError(`Provider returned ${response.status}`, response);
      await db.notificationDelivery.updateMany({
        where: { id: delivery.id, claimToken },
        data: {
          status: NotificationStatus.SENT,
          sentAt: new Date(),
          attempts: { increment: 1 },
          claimToken: null,
          claimedAt: null,
          lastError: null,
        },
      });
      results.push({ id: delivery.id, status: "sent" });
    } catch (cause) {
      const failure =
        cause instanceof ProviderError ? cause : new ProviderError("Provider request failed");
      const attempts = delivery.attempts + 1;
      const plan = retryPlan(failure, attempts);
      pauseUntil = plan.pauseUntil;
      await db.notificationDelivery.updateMany({
        where: { id: delivery.id, claimToken },
        data: {
          attempts,
          status: plan.exhausted ? NotificationStatus.FAILED : NotificationStatus.PENDING,
          nextAttemptAt: plan.nextAttemptAt,
          claimToken: null,
          claimedAt: null,
          lastError: failure.message,
        },
      });
      results.push({ id: delivery.id, status: plan.exhausted ? "failed" : "retry" });
    }
  }
  // Deliveries this run did not reach go back to the queue without a counted attempt.
  await db.notificationDelivery.updateMany({
    where: { claimToken },
    data: {
      status: NotificationStatus.PENDING,
      nextAttemptAt: pauseUntil,
      claimToken: null,
      claimedAt: null,
    },
  });
  return results;
}

/** Each channel has its own batch and time, so a failing provider cannot delay the other channels. */
export async function dispatchDue(frequency?: NotificationFrequency, limit = 100) {
  const batches = await Promise.all(
    channels.map((channel) => dispatchChannel(channel, frequency, limit)),
  );
  return batches.flat();
}

import { createHash } from "node:crypto";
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
import { chooseLanguage } from "./language-preference.ts";
import { composeMessage } from "./notification-message.ts";
import { telegramBot, webhookUrl } from "./notification-providers.ts";
import { ProviderError, retryPlan } from "./notification-retry.ts";
import { nextDigest } from "./notification-schedule.ts";
import { webPushKeys, webPushRequest } from "./web-push.ts";

export const eventTypes = Object.values(NotificationEventType);
export const channels = Object.values(NotificationChannel);
export const frequencies = Object.values(NotificationFrequency);
/** Why a message was left out. The settings page names these reasons in its language. */
export const skipReasons = {
  emailUnverified: "Email address is not verified",
  artistAlertOff: "Artist watch is no longer enabled",
  festivalAlertOff: "Festival alert is no longer enabled",
  noChannel: "No active channel subscription",
} as const;
export type DeliveryReason = keyof typeof skipReasons | "provider";
export const deliveryReason = (error: string | null): DeliveryReason | null =>
  error === null
    ? null
    : ((Object.keys(skipReasons) as (keyof typeof skipReasons)[]).find(
        (reason) => skipReasons[reason] === error,
      ) ?? "provider");
/** Browsers of one account. A further one replaces the one that was refreshed longest ago. */
export const maxSubscriptions = 10;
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
function followers(
  event: Pick<NotificationEvent, "artistId" | "festivalId">,
  type: NotificationEventType | Prisma.Sql,
) {
  if (event.artistId)
    return {
      table: Prisma.sql`"ArtistWatch"`,
      scope: Prisma.sql`p."artistId" = ${event.artistId}`,
    };
  const slug = event.festivalId.replace(/:\d{4}$/, "");
  return {
    table: Prisma.sql`"NotificationPreference"`,
    scope: Prisma.sql`p."eventType" = ${type}::"NotificationEventType"
      AND (p."festivalId" IN (${event.festivalId}, ${slug}) OR p."festivalId" IS NULL)`,
  };
}

/**
 * Whether delivery `d` of event `e` still has a matching preference that was active before the event.
 * `event` is that event or another one about the same festival or artist.
 */
function stillFollowed(
  event: Pick<NotificationEvent, "artistId" | "festivalId">,
  d = Prisma.sql`d`,
  e = Prisma.sql`e`,
) {
  const { table, scope } = followers(event, Prisma.sql`${e}.type`);
  return Prisma.sql`EXISTS (
    SELECT 1 FROM ${table} p WHERE p."userId" = ${d}."userId" AND p.channel = ${d}.channel
      AND ${scope} AND p.enabled AND p."activatedAt" <= ${e}."createdAt")`;
}

const ticketStates: NotificationEventType[] = [
  "TICKETS_ON_SALE",
  "TICKETS_LOW",
  "TICKETS_SOLD_OUT",
];
/**
 * A source can change its state often: the same ticket state reaches a user at most once in 24 hours.
 * An alert that still waits on this channel, for example for a weekly digest, holds back another one as well.
 * Neither counts while a later alert about a different state waits there and is still on: its message would end with
 * an old state.
 */
const notToldRecently = (event: NotificationEvent) =>
  ticketStates.includes(event.type)
    ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM "NotificationDelivery" d
        JOIN "NotificationEvent" e ON e.id = d."eventId"
        JOIN "NotificationEvent" latest ON latest.id = ${event.id}
        WHERE d."userId" = p."userId" AND e.id <> latest.id
          AND e."festivalId" = latest."festivalId" AND e.type = latest.type
          AND (d.status = 'SENT' AND d."sentAt" > latest."createdAt" - INTERVAL '24 hours'
            OR d.status IN ('PENDING', 'CLAIMED') AND d.channel = p.channel AND ${stillFollowed(event)})
          AND NOT EXISTS (
            SELECT 1 FROM "NotificationDelivery" waiting
            JOIN "NotificationEvent" other ON other.id = waiting."eventId"
            WHERE waiting."userId" = p."userId" AND waiting.channel = p.channel
              AND waiting.status = 'PENDING' AND other."festivalId" = e."festivalId"
              AND other.type <> e.type AND other."createdAt" > e."createdAt"
              AND other.type = ANY(${ticketStates}::"NotificationEventType"[])
              AND ${stillFollowed(event, Prisma.sql`waiting`, Prisma.sql`other`)}))`
    : Prisma.empty;

export async function recordChange(
  change: DetectedChange,
  client: typeof db | Prisma.TransactionClient = db,
  subscriptionCutoff?: { outboxId: string },
): Promise<NotificationEvent> {
  if (client === db) return db.$transaction((tx) => recordChange(change, tx, subscriptionCutoff));
  // Two publications of ticket states must see the deliveries of each other.
  if (ticketStates.includes(change.type))
    await client.$executeRaw`SELECT pg_advisory_xact_lock(
      hashtextextended(${`ticket-alert:${change.festivalId}`}, 0))`;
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
  const { table, scope } = followers(event, event.type);
  const festivalScope = event.artistId ? Prisma.sql`NULL::text` : Prisma.sql`p."festivalId"`;
  const preferences = await client.$queryRaw<EligiblePreference[]>(Prisma.sql`
    SELECT p."userId", p.channel, p.frequency, ${festivalScope} AS "festivalId", u."emailVerifiedAt"
    FROM ${table} p JOIN "User" u ON u.id = p."userId"
    WHERE p.enabled AND ${scope} AND p."activatedAt" <= ${cutoff} ${notToldRecently(event)}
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

/** The same changes keep their key on a retry; a message that lost a change gets another one. */
const messageKey = (deliveryIds: string[]) =>
  deliveryIds.length === 1
    ? deliveryIds[0]
    : createHash("sha256").update(deliveryIds.join()).digest("hex");

type Recipient = { id?: string; endpoint: string; metadata?: unknown };

async function send(
  deliveryId: string,
  channel: NotificationChannel,
  { endpoint, metadata }: Recipient,
  { title, text, message, url, settings }: ReturnType<typeof composeMessage>,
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
        text,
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
        text: `${title}\n${text}`,
      }),
    });
  }
  const keys = webPushKeys();
  if (!keys) throw new ProviderError("Web push is not configured");
  const push = webPushRequest(
    keys,
    { endpoint, metadata },
    { id: deliveryId, title, body: message, url, settings },
  );
  // An address outside the known push services is as final as a subscription that the browser ended.
  if (!push) return new Response(null, { status: 410 });
  // A push service does not redirect, and no other host may receive the message.
  return fetch(push.endpoint, {
    method: "POST",
    headers: push.headers,
    signal,
    redirect: "manual",
    body: push.body,
  });
}

const latest = (dates: readonly (Date | undefined)[]) =>
  dates.reduce((last, date) => (!last || (date && date > last) ? date : last), undefined);

async function dispatchChannel(
  channel: NotificationChannel,
  frequency: NotificationFrequency | undefined,
  limit: number,
) {
  const claimToken = crypto.randomUUID();
  const boundedLimit = Math.min(limit, 500);
  // These columns hold UTC without a zone; a bare NOW() would use the session's zone.
  const now = Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
  const messages = await db.$transaction(
    async (tx) => {
      // Claims take turns: parallel runs would share out the changes of one message.
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtextextended(${`notification-claim:${channel}`}, 0))`;
      return tx.$queryRaw<Array<{ ids: string[] }>>`
        WITH due AS (
          SELECT delivery.id, delivery."createdAt", COALESCE(delivery."messageId", concat_ws(':',
            delivery."userId", delivery.frequency,
            CASE WHEN delivery.frequency = 'IMMEDIATE' THEN event."festivalId" END)) AS message
          FROM "NotificationDelivery" AS delivery
          JOIN "NotificationEvent" AS event ON event.id = delivery."eventId"
          WHERE ((delivery.status = 'PENDING' AND delivery."nextAttemptAt" <= ${now}) OR (delivery.status
            = 'CLAIMED' AND delivery."claimedAt" < ${now} - INTERVAL '15 minutes'))
          ${frequency ? Prisma.sql`AND delivery.frequency = ${frequency}::"NotificationFrequency"` : Prisma.empty}
          AND delivery.channel = ${channel}::"NotificationChannel"
          FOR UPDATE OF delivery SKIP LOCKED
        ), batch AS (
          SELECT message, MIN("createdAt") AS since FROM due
          GROUP BY message ORDER BY since LIMIT ${boundedLimit}
        ), claimed AS (
          UPDATE "NotificationDelivery" AS delivery
          SET status = 'CLAIMED', "claimedAt" = ${now}, "claimToken" = ${claimToken}, "updatedAt" = ${now}
          FROM due JOIN batch USING (message) WHERE delivery.id = due.id
          RETURNING delivery.id, message, since
        )
        SELECT array_agg(id) AS ids FROM claimed GROUP BY message, since ORDER BY since
      `;
    },
    { maxWait: 10_000, timeout: 30_000 },
  );
  const results: { id: string; status: string }[] = [];
  const finish = async (
    ids: string[],
    outcome: string,
    data: Prisma.NotificationDeliveryUpdateManyMutationInput,
  ) => {
    const { count } = await db.notificationDelivery.updateMany({
      where: { id: { in: ids }, claimToken },
      data: { ...data, claimToken: null, claimedAt: null },
    });
    // An erased account takes both its preferences and its deliveries with it.
    if (count) results.push(...ids.map((id) => ({ id, status: outcome })));
  };
  const skip = (ids: string[], reason: keyof typeof skipReasons) =>
    finish(ids, "skipped", {
      status: NotificationStatus.SKIPPED,
      lastError: skipReasons[reason],
    });
  /** Deliveries that this run does not reach go back to the queue without a counted attempt. */
  const release = (nextAttemptAt?: Date, ids?: string[]) =>
    db.notificationDelivery.updateMany({
      where: { claimToken, id: ids && { in: ids } },
      data: {
        status: NotificationStatus.PENDING,
        nextAttemptAt,
        claimToken: null,
        claimedAt: null,
      },
    });
  // Finish before dispatch-production.sh gives up after 240 seconds, even when a provider is silent.
  const stopAt = Date.now() + 200_000;
  /** When a provider that asked to slow down may get the next request. */
  const pauses = new Map<string, Date>();
  /** The browsers of a batch use independent push services. Email and Telegram have one provider each. */
  const providerOf = ({ endpoint }: Recipient) =>
    channel === NotificationChannel.WEB_PUSH ? (URL.parse(endpoint)?.host ?? endpoint) : channel;
  /** Waits for a pause that ends within this run. Returns the end of a longer one. */
  const waitForPause = async (provider: string) => {
    const until = pauses.get(provider);
    if (!until || until.getTime() >= stopAt) return until;
    // An ordinary rate limit must not cost the rest of the batch a whole timer interval.
    await sleep(Math.max(until.getTime() - Date.now(), 0));
    pauses.delete(provider);
  };
  for (const { ids: claimed } of messages) {
    if (await waitForPause(channel)) break;
    const late = Date.now() >= stopAt;
    // Without any pause, all messages that are left keep their time. Otherwise each one needs a look at its browsers.
    if (late && !pauses.size) break;
    const deliveries = await db.notificationDelivery.findMany({
      where: { id: { in: claimed }, claimToken },
      include: {
        event: true,
        user: { select: { email: true, emailVerifiedAt: true, language: true } },
      },
      orderBy: [{ event: { createdAt: "asc" } }, { id: "asc" }],
    });
    if (!deliveries.length) continue;
    const { userId, user } = deliveries[0];
    if (channel === NotificationChannel.EMAIL && !user.emailVerifiedAt) {
      await skip(claimed, "emailUnverified");
      continue;
    }
    // Loaded with the deliveries, every change would carry its own copy of all rows of its user.
    const recipients: Recipient[] =
      channel === NotificationChannel.EMAIL
        ? [{ endpoint: user.email }]
        : await db.notificationSubscription.findMany({
            where: {
              userId,
              channel,
              enabled: true,
              ...(channel === NotificationChannel.TELEGRAM && {
                confirmedAt: { not: null },
              }),
            },
            orderBy: { updatedAt: "desc" },
            // Every browser gets the message, but an account has only one chat.
            take: channel === NotificationChannel.WEB_PUSH ? maxSubscriptions : 1,
            select: { id: true, endpoint: true, metadata: true },
          });
    // After a partial failure, a browser that has the message does not get it again.
    const missing = recipients.filter(
      ({ id }) => !id || !deliveries.every(({ deliveredTo }) => deliveredTo.includes(id)),
    );
    // A push service that asked for a long pause does not hold up the browsers of the other ones.
    const paused = new Map<Recipient, Date>();
    for (const recipient of missing) {
      const until = await waitForPause(providerOf(recipient));
      if (until) paused.set(recipient, until);
    }
    if (paused.size && (late || paused.size === missing.length)) {
      await release(latest([...paused.values()]), claimed);
      continue;
    }
    if (late) continue;
    const followed: typeof deliveries = [];
    for (const delivery of deliveries) {
      if (!delivery.event.dedupeKey.startsWith(channelTestKey(userId))) {
        const [follower] = await db.$queryRaw<Array<{ present: boolean }>>`
          SELECT ${stillFollowed(delivery.event)} AS present
          FROM "NotificationDelivery" d JOIN "NotificationEvent" e ON e.id = d."eventId"
          WHERE d.id = ${delivery.id}
        `;
        if (!follower?.present) {
          await skip(
            [delivery.id],
            delivery.event.artistId ? "artistAlertOff" : "festivalAlertOff",
          );
          continue;
        }
      }
      followed.push(delivery);
    }
    if (!followed.length) continue;
    const ids = followed.map((delivery) => delivery.id);
    if (!recipients.length) {
      await skip(ids, "noChannel");
      continue;
    }
    const messageId = messageKey(ids);
    const language = chooseLanguage(followed[0].language ?? user.language, null, null);
    const message = composeMessage(
      channel,
      followed.map((delivery) => delivery.event),
      language,
    );
    const deliver = async (recipient: Recipient) => {
      if (!missing.includes(recipient)) return "sent";
      // A claim or a chat can disappear between loading the message and reaching its recipient.
      const current = await db.notificationDelivery.updateMany({
        where: {
          id: { in: ids },
          claimToken,
          status: NotificationStatus.CLAIMED,
          user: recipient.id
            ? { notificationSubscriptions: { some: { id: recipient.id, enabled: true } } }
            : undefined,
        },
        data: { messageId, language },
      });
      if (current.count !== ids.length) return "lost";
      const response = await send(messageId, channel, recipient, message);
      if (channel === NotificationChannel.WEB_PUSH && [404, 410].includes(response.status)) {
        // The browser ended this subscription. It never becomes valid again.
        await db.notificationSubscription.deleteMany({ where: { id: recipient.id } });
        return "gone";
      }
      if (!response.ok) throw new ProviderError(`Provider returned ${response.status}`, response);
      if (recipient.id)
        await db.notificationDelivery.updateMany({
          where: { id: { in: ids }, claimToken },
          data: { deliveredTo: { push: recipient.id } },
        });
      return "sent";
    };
    const failures: { provider: string; error: ProviderError }[] = [];
    const outcomes = await Promise.all(
      recipients
        .filter((recipient) => !paused.has(recipient))
        .map((recipient) =>
          deliver(recipient).catch((cause) => {
            const error =
              cause instanceof ProviderError ? cause : new ProviderError("Provider request failed");
            failures.push({ provider: providerOf(recipient), error });
          }),
        ),
    );
    const reached = outcomes.includes("sent");
    const attempts = followed[0].attempts + 1;
    const plans = failures.map(({ provider, error }) => {
      const { pauseUntil, ...plan } = retryPlan(error, attempts);
      if (pauseUntil) pauses.set(provider, latest([pauses.get(provider), pauseUntil])!);
      return { error: error.message, ...plan };
    });
    for (const nextAttemptAt of paused.values())
      plans.push({ error: "Provider asked to wait", exhausted: false, nextAttemptAt });
    // A browser with a temporary problem decides how long the message is tried again. The next attempt is for all
    // browsers without the message, so it waits for the service that asked for the longest time.
    const plan = plans.find((item) => !item.exhausted) ?? plans[0];
    if (plan && !(reached && plan.exhausted))
      await finish(ids, plan.exhausted ? "failed" : "retry", {
        attempts,
        status: plan.exhausted ? NotificationStatus.FAILED : NotificationStatus.PENDING,
        nextAttemptAt: latest(plans.map((item) => item.nextAttemptAt)),
        lastError: plan.error,
      });
    else if (reached)
      await finish(ids, "sent", {
        status: NotificationStatus.SENT,
        sentAt: new Date(),
        attempts,
        lastError: null,
      });
    else if (outcomes.includes("gone")) await skip(ids, "noChannel");
  }
  await release(pauses.get(channel));
  return results;
}

/** Each channel has its own batch and time, so a failing provider cannot delay the other channels. */
export async function dispatchDue(frequency?: NotificationFrequency, limit = 100) {
  const batches = await Promise.all(
    channels.map((channel) => dispatchChannel(channel, frequency, limit)),
  );
  return batches.flat();
}

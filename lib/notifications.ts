import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { all } from "@prisma/orm-postgres/orm-client";
import { database, lockInTransaction, type DatabaseReader, type EnumValue } from "./database.ts";
import { constantSql } from "./database-values.ts";
import { chooseLanguage } from "./language-preference.ts";
import { composeMessage } from "./notification-message.ts";
import { telegramBot, webhookUrl } from "./notification-providers.ts";
import { ProviderError, retryPlan } from "./notification-retry.ts";
import { nextDigest } from "./notification-schedule.ts";
import { webPushKeys, webPushRequest } from "./web-push.ts";

const { sql } = database.raw;
const { NotificationEventType, NotificationChannel, NotificationFrequency } =
  database.nativeEnums.public;
export const eventTypes = NotificationEventType.values;
export const channels = NotificationChannel.values;
export const frequencies = NotificationFrequency.values;
type EventType = EnumValue<"NotificationEventType">;
type Channel = EnumValue<"NotificationChannel">;
type Frequency = EnumValue<"NotificationFrequency">;
type FollowedEvent = { artistId: string | null; festivalId: string };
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
  type: EventType;
  title: string;
  message: string;
  url?: string;
  occurredAt: Date;
  payload?: JsonValue;
};

/** Key prefix of a user's own channel test, which needs no alert preference. */
export const channelTestKey = (userId: string) => `user-test:${userId}:`;

/** A Telegram chat counts only after it confirmed itself with a one-time code. */
export const subscriptionActive = (item: {
  channel: Channel;
  enabled: boolean;
  confirmedAt: Date | null;
}) => item.enabled && (item.channel !== "TELEGRAM" || item.confirmedAt !== null);

/** A constant part of a statement, such as the name of a joined table. */
const part = (text: string) => sql(constantSql(text)).returns("pg/text@1");
type Part = ReturnType<typeof part>;

/** Rows `p` that follow an event. Settings store a festival slug, events carry `slug:year`. */
function followers(event: FollowedEvent, type: EventType | Part) {
  if (event.artistId)
    return {
      table: part('"ArtistWatch"'),
      scope: sql`p."artistId" = ${event.artistId}`.returns("pg/bool@1"),
    };
  const slug = event.festivalId.replace(/:\d{4}$/, "");
  return {
    table: part('"NotificationPreference"'),
    scope: sql`p."eventType" = ${type}::"NotificationEventType"
      AND (p."festivalId" IN (${event.festivalId}, ${slug}) OR p."festivalId" IS NULL)`.returns(
      "pg/bool@1",
    ),
  };
}

/**
 * Whether delivery `d` of event `e` still has a matching preference that was active before the event.
 * `event` is that event or another one about the same festival or artist.
 */
function stillFollowed(event: FollowedEvent, delivery = "d", eventAlias = "e") {
  const [d, e] = [part(delivery), part(eventAlias)];
  const { table, scope } = followers(event, part(`${eventAlias}.type`));
  return sql`EXISTS (
    SELECT 1 FROM ${table} p WHERE p."userId" = ${d}."userId" AND p.channel = ${d}.channel
      AND ${scope} AND p.enabled AND p."activatedAt" <= ${e}."createdAt")`.returns("pg/bool@1");
}

const ticketStates: readonly string[] = ["TICKETS_ON_SALE", "TICKETS_LOW", "TICKETS_SOLD_OUT"];
/**
 * A source can change its state often: the same ticket state reaches a user at most once in 24 hours.
 * An alert that still waits on this channel, for example for a weekly digest, holds back another one as well.
 * Neither counts while a later alert about a different state waits there and is still on: its message would end with
 * an old state.
 */
const notToldRecently = (event: FollowedEvent & { id: string; type: EventType }) =>
  ticketStates.includes(event.type)
    ? sql`AND NOT EXISTS (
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
              AND other.type IN (${part(ticketStates.map((state) => `'${state}'`).join())})
              AND ${stillFollowed(event, "waiting", "other")}))`.returns("pg/bool@1")
    : part("");

/** A caller that passes a client owns the transaction. */
export async function recordChange(
  change: DetectedChange,
  client?: DatabaseReader,
  subscriptionCutoff?: { outboxId: string },
) {
  return client
    ? recordInTransaction(change, client, subscriptionCutoff)
    : database.transaction((tx) => recordInTransaction(change, tx));
}

async function recordInTransaction(
  change: DetectedChange,
  client: DatabaseReader,
  subscriptionCutoff?: { outboxId: string },
) {
  const { NotificationDelivery, NotificationEvent } = client.orm.public;
  // Two publications of ticket states must see the deliveries of each other.
  if (ticketStates.includes(change.type))
    await lockInTransaction(client, `ticket-alert:${change.festivalId}`);
  const created = await NotificationEvent.createAndCount([change], { onConflict: "skip" });
  const event = await NotificationEvent.where({ dedupeKey: change.dedupeKey }).firstOrThrow();
  // No retrospective fan-out to people who followed after the publication.
  if (!created) return event;
  // Compare full PostgreSQL precision in one snapshot; JS Date would truncate microseconds.
  const [source, sourceId] = subscriptionCutoff
    ? [part('"IngestionNotificationOutbox"'), subscriptionCutoff.outboxId]
    : [part('"NotificationEvent"'), event.id];
  const { table, scope } = followers(event, event.type);
  const festivalScope = part(event.artistId ? "NULL::text" : 'p."festivalId"');
  const eligible = sql`
    SELECT p."userId", p.channel, p.frequency, ${festivalScope} AS "festivalId",
      u."emailVerifiedAt" IS NOT NULL AS "emailVerified"
    FROM ${table} p JOIN "User" u ON u.id = p."userId"
    WHERE p.enabled AND ${scope}
      AND p."activatedAt" <= (SELECT "createdAt" FROM ${source} WHERE id = ${sourceId})
      ${notToldRecently(event)}
  `.returnsRow({
    userId: "pg/text@1",
    channel: database.sql.public.NotificationPreference.columns.channel,
    frequency: database.sql.public.NotificationPreference.columns.frequency,
    festivalId: { codecId: "pg/text@1", nullable: true },
    emailVerified: "pg/bool@1",
  });
  const preferences = await client.query(eligible.build());
  const effectivePreferences = new Map<string, (typeof preferences)[number]>();
  for (const preference of preferences) {
    if (preference.channel === "EMAIL" && !preference.emailVerified) continue;
    const key = `${preference.userId}:${preference.channel}`;
    const current = effectivePreferences.get(key);
    // Each narrower scope extends the wider one: all festivals (null), slug, slug:year.
    if (!current || (current.festivalId?.length ?? 0) < (preference.festivalId?.length ?? 0))
      effectivePreferences.set(key, preference);
  }
  await NotificationDelivery.createAndCount(
    [...effectivePreferences.values()].map((p) => ({
      eventId: event.id,
      userId: p.userId,
      channel: p.channel,
      frequency: p.frequency,
      nextAttemptAt: p.frequency === "IMMEDIATE" ? new Date() : nextDigest(p.frequency),
    })),
    { onConflict: "skip" },
  );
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
  channel: Channel,
  { endpoint, metadata }: Recipient,
  { title, text, message, url, settings }: ReturnType<typeof composeMessage>,
) {
  const headers = { "content-type": "application/json", "idempotency-key": deliveryId };
  const signal = AbortSignal.timeout(10_000);
  if (channel === "EMAIL") {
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
  if (channel === "TELEGRAM") {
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

async function dispatchChannel(channel: Channel, frequency: Frequency | undefined, limit: number) {
  const claimToken = crypto.randomUUID();
  const boundedLimit = Math.min(limit, 500);
  // These columns hold UTC without a zone; a bare NOW() would use the session's zone.
  const now = part("(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')");
  const ofFrequency = frequency
    ? sql`AND delivery.frequency = ${frequency}::"NotificationFrequency"`.returns("pg/bool@1")
    : part("");
  const claim = sql`
    WITH due AS (
      SELECT delivery.id, delivery."createdAt", COALESCE(delivery."messageId", concat_ws(':',
        delivery."userId", delivery.frequency,
        CASE WHEN delivery.frequency = 'IMMEDIATE' THEN event."festivalId" END)) AS message
      FROM "NotificationDelivery" AS delivery
      JOIN "NotificationEvent" AS event ON event.id = delivery."eventId"
      WHERE ((delivery.status = 'PENDING' AND delivery."nextAttemptAt" <= ${now}) OR (delivery.status
        = 'CLAIMED' AND delivery."claimedAt" < ${now} - INTERVAL '15 minutes'))
      ${ofFrequency}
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
    SELECT string_agg(id, ',') AS ids FROM claimed GROUP BY message, since ORDER BY since
  `.returnsRow({ ids: "pg/text@1" });
  const messages = await database.transaction(
    async (tx) => {
      // Claims take turns: parallel runs would share out the changes of one message.
      await lockInTransaction(tx, `notification-claim:${channel}`);
      return tx.query(claim.build());
    },
    { timeout: 30_000 },
  );
  const { NotificationDelivery, NotificationSubscription } = database.orm.public;
  const claimedBy = (ids: readonly string[]) =>
    NotificationDelivery.where({ claimToken }).where((row) => row.id.in(ids));
  const results: { id: string; status: string }[] = [];
  const finish = async (
    ids: string[],
    outcome: string,
    data: Parameters<ReturnType<typeof claimedBy>["updateAndCount"]>[0],
  ) => {
    const count = await claimedBy(ids).updateAndCount({
      ...data,
      claimToken: null,
      claimedAt: null,
    });
    // An erased account takes both its preferences and its deliveries with it.
    if (count) results.push(...ids.map((id) => ({ id, status: outcome })));
  };
  const skip = (ids: string[], reason: keyof typeof skipReasons) =>
    finish(ids, "skipped", {
      status: "SKIPPED",
      lastError: skipReasons[reason],
    });
  /** Deliveries that this run does not reach go back to the queue without a counted attempt. */
  const release = (nextAttemptAt?: Date, ids?: string[]) =>
    (ids ? claimedBy(ids) : NotificationDelivery.where({ claimToken })).updateAndCount({
      status: "PENDING",
      nextAttemptAt,
      claimToken: null,
      claimedAt: null,
    });
  // Finish before dispatch-production.sh gives up after 240 seconds, even when a provider is silent.
  const stopAt = Date.now() + 200_000;
  /** When a provider that asked to slow down may get the next request. */
  const pauses = new Map<string, Date>();
  /** The browsers of a batch use independent push services. Email and Telegram have one provider each. */
  const providerOf = ({ endpoint }: Recipient) =>
    channel === "WEB_PUSH" ? (URL.parse(endpoint)?.host ?? endpoint) : channel;
  /** Waits for a pause that ends within this run. Returns the end of a longer one. */
  const waitForPause = async (provider: string) => {
    const until = pauses.get(provider);
    if (!until || until.getTime() >= stopAt) return until;
    // An ordinary rate limit must not cost the rest of the batch a whole timer interval.
    await sleep(Math.max(until.getTime() - Date.now(), 0));
    pauses.delete(provider);
  };
  for (const { ids: claimedIds } of messages) {
    const claimed = claimedIds.split(",");
    if (await waitForPause(channel)) break;
    const late = Date.now() >= stopAt;
    // Without any pause, all messages that are left keep their time. Otherwise each one needs a look at its browsers.
    if (late && !pauses.size) break;
    const rows = await claimedBy(claimed)
      .orderBy([(row) => row.event.createdAt.asc(), (row) => row.id.asc()])
      .include("event")
      .include("user", (user) => user.select("email", "emailVerifiedAt", "language"))
      .all();
    const deliveries = rows.map((row) => ({ ...row, user: row.user! }));
    if (!deliveries.length) continue;
    const { userId, user } = deliveries[0];
    if (channel === "EMAIL" && !user.emailVerifiedAt) {
      await skip(claimed, "emailUnverified");
      continue;
    }
    // Loaded with the deliveries, every change would carry its own copy of all rows of its user.
    const recipients: Recipient[] =
      channel === "EMAIL"
        ? [{ endpoint: user.email }]
        : await NotificationSubscription.where({ userId, channel, enabled: true })
            .where((row) => (channel === "TELEGRAM" ? row.confirmedAt.isNotNull() : all()))
            .orderBy((row) => row.updatedAt.desc())
            // Every browser gets the message, but an account has only one chat.
            .limit(channel === "WEB_PUSH" ? maxSubscriptions : 1)
            .select("id", "endpoint", "metadata")
            .all();
    // After a partial failure, a browser that has the message does not get it again.
    const missing = recipients.filter(
      ({ id }) => !id || !deliveries.every(({ deliveredTo }) => deliveredTo?.includes(id)),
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
        const followedNow = sql`
          SELECT ${stillFollowed(delivery.event)} AS present
          FROM "NotificationDelivery" d JOIN "NotificationEvent" e ON e.id = d."eventId"
          WHERE d.id = ${delivery.id}
        `.returnsRow({ present: "pg/bool@1" });
        const [follower] = await database.query(followedNow.build());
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
      const current = await claimedBy(ids)
        .where({ status: "CLAIMED" })
        .where((row) =>
          recipient.id
            ? row.user.some((user) =>
                user.notificationSubscriptions.some({ id: recipient.id!, enabled: true }),
              )
            : all(),
        )
        .updateAndCount({ messageId, language });
      if (current !== ids.length) return "lost";
      const response = await send(messageId, channel, recipient, message);
      if (channel === "WEB_PUSH" && [404, 410].includes(response.status)) {
        // The browser ended this subscription. It never becomes valid again.
        await NotificationSubscription.where({ id: recipient.id! }).deleteAndCount();
        return "gone";
      }
      if (!response.ok) throw new ProviderError(`Provider returned ${response.status}`, response);
      if (recipient.id)
        // One statement: the browsers of a message are served at the same time.
        await database.execute(
          sql`UPDATE "NotificationDelivery"
            SET "deliveredTo" = array_append("deliveredTo", ${recipient.id}), "updatedAt" = ${now}
            WHERE "claimToken" = ${claimToken}
              AND id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`
            .affectedCount()
            .build(),
        );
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
        status: plan.exhausted ? "FAILED" : "PENDING",
        nextAttemptAt: latest(plans.map((item) => item.nextAttemptAt)),
        lastError: plan.error,
      });
    else if (reached)
      await finish(ids, "sent", {
        status: "SENT",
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
export async function dispatchDue(frequency?: Frequency, limit = 100) {
  const batches = await Promise.all(
    channels.map((channel) => dispatchChannel(channel, frequency, limit)),
  );
  return batches.flat();
}

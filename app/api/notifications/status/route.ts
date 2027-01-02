import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { database, lockInTransaction } from "@/lib/database";
import { error, requireUser } from "@/lib/api";
import { chooseLanguage } from "@/lib/language-preference";
import { alertCopy } from "@/lib/notification-copy";
import { notificationProviderState } from "@/lib/notification-providers";
import { channels, channelTestKey, deliveryReason, subscriptionActive } from "@/lib/notifications";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { webPushKeys } from "@/lib/web-push";

const requestSchema = z.object({ channel: z.enum(channels) });
const { NotificationDelivery, NotificationSubscription, TelegramConnectCode } = database.orm.public;
const testIntervalMs = 60_000;

export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const [subscriptions, recent, unusedTelegramCode] = await Promise.all([
    NotificationSubscription.where({ userId: user.id })
      .select("id", "channel", "endpoint", "enabled", "confirmedAt", "updatedAt")
      .all(),
    NotificationDelivery.where({ userId: user.id })
      .orderBy((row) => row.createdAt.desc())
      .limit(20)
      .select("channel", "status", "attempts", "sentAt", "updatedAt", "lastError")
      .all(),
    TelegramConnectCode.where({ userId: user.id }).select("userId").first(),
  ]);
  return Response.json({
    subscriptions: subscriptions.map(({ endpoint, ...item }) => ({
      ...item,
      enabled: subscriptionActive(item),
      // Addresses stay on the server. The end of a chat ID tells the user which chat is connected.
      chat: item.channel === "TELEGRAM" ? endpoint.slice(-4) : undefined,
    })),
    recent: recent.map(({ lastError, ...delivery }) => ({
      ...delivery,
      reason: deliveryReason(lastError),
    })),
    // A chat that connects itself deletes the code of its link.
    telegramLinkUnused: unusedTelegramCode !== null,
    emailVerified: user.emailVerified,
    providers: notificationProviderState(),
    webPushPublicKey: webPushKeys()?.publicKey ?? null,
  });
}

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const parsed = requestSchema.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid channel.");
  if (!notificationProviderState()[parsed.data.channel])
    return error("This channel is unavailable.", 503);
  if (parsed.data.channel === "EMAIL" && !user.emailVerified)
    return error("Verify your account email before sending an email test.", 409);
  if (parsed.data.channel !== "EMAIL") {
    const enrolled = await NotificationSubscription.where({
      userId: user.id,
      channel: parsed.data.channel,
    }).all();
    if (!enrolled.some(subscriptionActive))
      return error("Enroll and enable this channel before sending a test.", 409);
  }
  const testKey = `${channelTestKey(user.id)}${parsed.data.channel}:`;
  const delivery = await database.transaction(async (tx) => {
    // Parallel requests wait here, so only the first one finds no recent test.
    await lockInTransaction(tx, testKey);
    const { NotificationDelivery, NotificationEvent, User } = tx.orm.public;
    const since = new Date(Date.now() - testIntervalMs);
    const recent = await NotificationDelivery.where({ userId: user.id })
      .where((row) =>
        row.event.some((event) =>
          and(event.dedupeKey.like(`${testKey}%`), event.occurredAt.gt(since)),
        ),
      )
      .select("id")
      .first();
    if (recent) return null;
    const { language } = await User.where({ id: user.id }).select("language").firstOrThrow();
    const event = await NotificationEvent.create({
      dedupeKey: `${testKey}${Date.now()}`,
      festivalId: "notification-test",
      type: "TIMETABLE_PUBLISHED",
      ...alertCopy[chooseLanguage(language, null, null)].test,
      occurredAt: new Date(),
    });
    return NotificationDelivery.create({
      eventId: event.id,
      userId: user.id,
      channel: parsed.data.channel,
      frequency: "IMMEDIATE",
      status: "PENDING",
      nextAttemptAt: new Date(),
    });
  });
  if (!delivery) return error("A test was requested recently. Try again later.", 429);
  return Response.json({ queued: true, deliveryId: delivery.id }, { status: 202 });
}

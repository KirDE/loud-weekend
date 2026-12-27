import { z } from "zod";
import { NotificationChannel, NotificationFrequency, NotificationStatus } from "@prisma/client";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";
import { chooseLanguage } from "@/lib/language-preference";
import { alertCopy } from "@/lib/notification-copy";
import { notificationProviderState } from "@/lib/notification-providers";
import { channelTestKey, deliveryReason, subscriptionActive } from "@/lib/notifications";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { webPushKeys } from "@/lib/web-push";

const requestSchema = z.object({ channel: z.nativeEnum(NotificationChannel) });
const testIntervalMs = 60_000;

export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const [subscriptions, recent, unusedTelegramCodes] = await Promise.all([
    db.notificationSubscription.findMany({
      where: { userId: user.id },
      select: {
        id: true,
        channel: true,
        endpoint: true,
        enabled: true,
        confirmedAt: true,
        updatedAt: true,
      },
    }),
    db.notificationDelivery.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: {
        channel: true,
        status: true,
        attempts: true,
        sentAt: true,
        updatedAt: true,
        lastError: true,
      },
    }),
    db.telegramConnectCode.count({ where: { userId: user.id } }),
  ]);
  return Response.json({
    subscriptions: subscriptions.map((item) => ({
      ...item,
      enabled: subscriptionActive(item),
      endpoint:
        item.channel === NotificationChannel.EMAIL
          ? "account email"
          : item.channel === NotificationChannel.TELEGRAM
            ? `chat …${item.endpoint.slice(-4)}`
            : "browser subscription",
    })),
    recent: recent.map(({ lastError, ...delivery }) => ({
      ...delivery,
      reason: deliveryReason(lastError),
    })),
    // A chat that connects itself deletes the code of its link.
    telegramLinkUnused: unusedTelegramCodes > 0,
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
  if (parsed.data.channel === NotificationChannel.EMAIL && !user.emailVerified)
    return error("Verify your account email before sending an email test.", 409);
  if (parsed.data.channel !== NotificationChannel.EMAIL) {
    const enrolled = await db.notificationSubscription.findMany({
      where: { userId: user.id, channel: parsed.data.channel },
    });
    if (!enrolled.some(subscriptionActive))
      return error("Enroll and enable this channel before sending a test.", 409);
  }
  const testKey = `${channelTestKey(user.id)}${parsed.data.channel}:`;
  const delivery = await db.$transaction(async (tx) => {
    // Parallel requests wait here, so only the first one finds no recent test.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${testKey}, 0))`;
    const recent = await tx.notificationDelivery.findFirst({
      where: {
        userId: user.id,
        event: {
          dedupeKey: { startsWith: testKey },
          occurredAt: { gt: new Date(Date.now() - testIntervalMs) },
        },
      },
      select: { id: true },
    });
    if (recent) return null;
    const { language } = await tx.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { language: true },
    });
    const event = await tx.notificationEvent.create({
      data: {
        dedupeKey: `${testKey}${Date.now()}`,
        festivalId: "notification-test",
        type: "TIMETABLE_PUBLISHED",
        ...alertCopy[chooseLanguage(language, null, null)].test,
        occurredAt: new Date(),
      },
    });
    return tx.notificationDelivery.create({
      data: {
        eventId: event.id,
        userId: user.id,
        channel: parsed.data.channel,
        frequency: NotificationFrequency.IMMEDIATE,
        status: NotificationStatus.PENDING,
        nextAttemptAt: new Date(),
      },
    });
  });
  if (!delivery) return error("A test was requested recently. Try again later.", 429);
  return Response.json({ queued: true, deliveryId: delivery.id }, { status: 202 });
}

import { Prisma } from "@prisma/client";
import { z } from "zod";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";
import { channels, maxSubscriptions } from "@/lib/notifications";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { lockSession } from "@/lib/session-lock";
import { pushSubscription } from "@/lib/web-push";
// A browser push subscription holds its endpoint, an expiry time and two short keys.
const maxMetadataLength = 4096;
const subscription = z.object({
  // A Telegram chat is added only by its own message to the bot.
  channel: z.enum(channels).exclude(["TELEGRAM"]),
  endpoint: z.string().min(1).max(2048),
  metadata: z
    .json()
    .refine((value) => JSON.stringify(value).length <= maxMetadataLength)
    .optional(),
  enabled: z.boolean().default(true),
});
const removal = z.object({ id: z.string().min(1) });
export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  return Response.json({
    subscriptions: await db.notificationSubscription.findMany({ where: { userId: user.id } }),
  });
}
export async function PUT(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const { user } = session;
  const parsed = subscription.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid notification subscription.");
  const metadata = parsed.data.metadata as Prisma.InputJsonValue | undefined;
  const { channel, endpoint, enabled } = parsed.data;
  if (
    channel === "WEB_PUSH" &&
    !pushSubscription.safeParse({ ...(metadata as object | undefined), endpoint }).success
  )
    return error("This browser's push service is not supported.", 422);
  // The second lock is for two accounts that enable the same browser at the same time.
  const lockKeys = [
    `notification-subscriptions:${user.id}:${channel}`,
    `notification-endpoint:${channel}:${endpoint}`,
  ];
  const saved = await db.$transaction(async (tx) => {
    if (!(await lockSession(tx, session))) return null;
    // Parallel requests wait here. Otherwise one could remove a row that another has just refreshed.
    for (const lockKey of lockKeys)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const stored = await tx.notificationSubscription.upsert({
      where: { userId_channel_endpoint: { userId: user.id, channel, endpoint } },
      update: { enabled, metadata },
      create: { userId: user.id, channel, endpoint, enabled, metadata },
    });
    // A browser belongs to the account that enabled it last, not to an earlier user of the same device.
    if (channel === "WEB_PUSH")
      await tx.notificationSubscription.deleteMany({
        where: { channel, endpoint, userId: { not: user.id } },
      });
    await tx.$executeRaw`
      DELETE FROM "NotificationSubscription" WHERE id IN (
        SELECT id FROM "NotificationSubscription"
        WHERE "userId" = ${user.id} AND channel = ${channel}::"NotificationChannel"
        ORDER BY "updatedAt" DESC OFFSET ${maxSubscriptions}
      )
    `;
    return stored;
  });
  return saved ? Response.json({ subscription: saved }) : error("Authentication required.", 401);
}
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const parsed = removal.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid subscription id.");
  const removed = await db.notificationSubscription.deleteMany({
    where: { id: parsed.data.id, userId: user.id },
  });
  if (!removed.count) return error("Subscription not found.", 404);
  return Response.json({ deleted: true });
}

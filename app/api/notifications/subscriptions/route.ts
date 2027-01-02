import { z } from "zod";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { database, lockInTransaction } from "@/lib/database";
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
    subscriptions: await database.orm.public.NotificationSubscription.where({
      userId: user.id,
    }).all(),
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
  const { channel, endpoint, metadata } = parsed.data;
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
  const saved = await database.transaction(async (tx) => {
    if (!(await lockSession(tx, session))) return null;
    // Parallel requests wait here. Otherwise one could remove a row that another has just refreshed.
    for (const lockKey of lockKeys) await lockInTransaction(tx, lockKey);
    const { NotificationSubscription } = tx.orm.public;
    const change = { enabled: parsed.data.enabled, ...(metadata !== undefined && { metadata }) };
    const stored = await NotificationSubscription.upsert({
      create: { userId: user.id, channel, endpoint, ...change },
      update: change,
      conflictOn: ["userId", "channel", "endpoint"],
    });
    // A browser belongs to the account that enabled it last, not to an earlier user of the same device.
    if (channel === "WEB_PUSH")
      await NotificationSubscription.where({ channel, endpoint })
        .where((row) => row.userId.neq(user.id))
        .deleteAndCount();
    const surplus = await NotificationSubscription.where({ userId: user.id, channel })
      .orderBy((row) => row.updatedAt.desc())
      .offset(maxSubscriptions)
      .select("id")
      .all();
    await NotificationSubscription.where((row) =>
      row.id.in(surplus.map(({ id }) => id)),
    ).deleteAndCount();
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
  const removed = await database.orm.public.NotificationSubscription.where({
    id: parsed.data.id,
    userId: user.id,
  }).deleteAndCount();
  if (!removed) return error("Subscription not found.", 404);
  return Response.json({ deleted: true });
}

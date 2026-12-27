import { z } from "zod";
import { Prisma } from "@prisma/client";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { error, requireUser } from "@/lib/api";
import { channels, eventTypes, frequencies } from "@/lib/notifications";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
const preference = z.object({
  festivalId: z.string().min(1).nullable().optional(),
  artistId: z.string().min(1).nullable().optional(),
  eventType: z.enum(eventTypes),
  channel: z.enum(channels),
  frequency: z.enum(frequencies),
  enabled: z.boolean().default(true),
});
const removal = z.object({ id: z.string().min(1) });
export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const [preferences, watches] = await Promise.all([
    db.notificationPreference.findMany({
      where: { userId: user.id },
      orderBy: { updatedAt: "desc" },
    }),
    db.artistWatch.findMany({
      where: { userId: user.id },
      orderBy: { updatedAt: "desc" },
      include: { artist: { select: { name: true, slug: true, origin: true } } },
    }),
  ]);
  return Response.json(
    {
      preferences: [
        ...preferences,
        ...watches.map((watch) => ({ ...watch, festivalId: null, eventType: "ARTIST_ADDED" })),
      ],
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}
export async function PUT(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const parsed = preference.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid notification preference.");
  if (parsed.data.channel === "EMAIL" && parsed.data.enabled && !user.emailVerified)
    return error("Verify your account email before enabling email notifications.", 409);
  const festivalId = parsed.data.festivalId ?? null;
  const artistId = parsed.data.artistId ?? null;
  if (artistId && (festivalId || parsed.data.eventType !== "ARTIST_ADDED"))
    return error("Artist watches require Artist added and no festival restriction.");
  if (
    artistId &&
    !(await db.artist.findFirst({
      where: { id: artistId, ...(parsed.data.enabled ? { identityState: "LINKED" as const } : {}) },
    }))
  )
    return error("Choose a linked canonical artist.");
  if (artistId) {
    const watch = await db.artistWatch.upsert({
      where: {
        userId_artistId_channel: { userId: user.id, artistId, channel: parsed.data.channel },
      },
      create: {
        userId: user.id,
        artistId,
        channel: parsed.data.channel,
        frequency: parsed.data.frequency,
        enabled: parsed.data.enabled,
      },
      update: { frequency: parsed.data.frequency, enabled: parsed.data.enabled },
    });
    return Response.json({ preference: { ...watch, festivalId: null, eventType: "ARTIST_ADDED" } });
  }
  // Old alerts for a festival that is gone can still be turned off.
  const [slug, year] = festivalId?.split(/:(?=\d{4}$)/) ?? [];
  if (
    slug !== undefined &&
    parsed.data.enabled &&
    !(await db.festival.findFirst({
      where: { slug, ...(year && { editions: { some: { year: Number(year) } } }) },
      select: { id: true },
    }))
  )
    return error("Choose an existing festival.");
  const saved = await db.$transaction(async (tx) => {
    const lockKey = [
      user.id,
      festivalId ?? "<global>",
      parsed.data.eventType,
      parsed.data.channel,
    ].join(":");
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
    const existing = await tx.notificationPreference.findFirst({
      where: {
        userId: user.id,
        festivalId,
        eventType: parsed.data.eventType,
        channel: parsed.data.channel,
      },
    });
    return existing
      ? tx.notificationPreference.update({
          where: { id: existing.id },
          data: { frequency: parsed.data.frequency, enabled: parsed.data.enabled },
        })
      : tx.notificationPreference.create({
          data: {
            userId: user.id,
            festivalId,
            eventType: parsed.data.eventType,
            channel: parsed.data.channel,
            frequency: parsed.data.frequency,
            enabled: parsed.data.enabled,
          },
        });
  });
  return Response.json({ preference: saved });
}
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const parsed = removal.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid preference id.");
  const removed = await db.notificationPreference.deleteMany({
    where: { id: parsed.data.id, userId: user.id },
  });
  const removedWatch = await db.artistWatch.deleteMany({
    where: { id: parsed.data.id, userId: user.id },
  });
  if (!removed.count && !removedWatch.count) return error("Preference not found.", 404);
  return Response.json({ deleted: true });
}

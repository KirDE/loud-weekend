import { all } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { database, lockInTransaction } from "@/lib/database";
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
const { Artist, ArtistWatch, Festival, NotificationPreference } = database.orm.public;
const removal = z.object({ id: z.string().min(1) });
export async function GET() {
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const [preferences, watches] = await Promise.all([
    NotificationPreference.where({ userId: user.id })
      .orderBy((row) => row.updatedAt.desc())
      .all(),
    ArtistWatch.where({ userId: user.id })
      .orderBy((row) => row.updatedAt.desc())
      .include("artist", (artist) => artist.select("name", "slug", "origin"))
      .all(),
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
    !(await Artist.where({
      id: artistId,
      ...(parsed.data.enabled && { identityState: "LINKED" as const }),
    })
      .select("id")
      .first())
  )
    return error("Choose a linked canonical artist.");
  if (artistId) {
    const watch = await ArtistWatch.upsert({
      conflictOn: ["userId", "artistId", "channel"],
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
    !(await Festival.where({ slug })
      .where((row) => (year ? row.editions.some({ year: Number(year) }) : all()))
      .select("id")
      .first())
  )
    return error("Choose an existing festival.");
  const saved = await database.transaction(async (tx) => {
    const lockKey = [
      user.id,
      festivalId ?? "<global>",
      parsed.data.eventType,
      parsed.data.channel,
    ].join(":");
    await lockInTransaction(tx, lockKey);
    const { NotificationPreference } = tx.orm.public;
    const { eventType, channel, frequency, enabled } = parsed.data;
    const key = { userId: user.id, festivalId, eventType, channel };
    return (
      (await NotificationPreference.where(key).updateFirst({ frequency, enabled })) ??
      NotificationPreference.create({ ...key, frequency, enabled })
    );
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
  const own = { id: parsed.data.id, userId: user.id };
  const removed = await NotificationPreference.where(own).deleteAndCount();
  const removedWatch = await ArtistWatch.where(own).deleteAndCount();
  if (!removed && !removedWatch) return error("Preference not found.", 404);
  return Response.json({ deleted: true });
}

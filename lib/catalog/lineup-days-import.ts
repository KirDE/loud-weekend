import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { isOnOfficialSite } from "../official-site.ts";
import { timetableEntrySchema } from "../timetables.ts";
import { createPublication } from "./publication-effects.ts";
import { within } from "../transaction-bridge.ts";

export const day = timetableEntrySchema.shape.date;
const documentSchema = z.strictObject({
  festivalSlug: z.string().trim().min(1),
  editionYear: z.number().int(),
  startDate: day,
  endDate: day,
  sourceUrl: z.string().max(2000).url(),
  observedAt: z.string().datetime({ offset: true }),
  entries: z
    .array(
      z.strictObject({
        artistSlug: z.string().trim().min(1),
        dates: z.array(day).max(31),
        status: z.enum(["announced", "cancelled"]),
      }),
    )
    .min(1)
    .max(1000),
});

const toDate = (value: string) => new Date(`${value}T00:00:00Z`);
export const dateOnly = (value: Date) => value.toISOString().slice(0, 10);

type Day = z.infer<typeof day>;
type LineupDayEntry = z.infer<typeof documentSchema>["entries"][number];

/** Locks one edition and reads its acts with their present days. */
export async function lockLineupDayEdition(
  tx: Prisma.TransactionClient,
  where: Prisma.FestivalEditionWhereInput,
) {
  const { id } = await tx.festivalEdition.findFirstOrThrow({ where, select: { id: true } });
  await tx.$queryRaw`SELECT id FROM "FestivalEdition" WHERE id = ${id} FOR UPDATE`;
  return tx.festivalEdition.findUniqueOrThrow({
    where: { id },
    include: {
      festival: true,
      lineup: { include: { artist: true } },
      lineupDays: { include: { artist: { select: { slug: true } } } },
    },
  });
}

type WriteInput = {
  edition: Awaited<ReturnType<typeof lockLineupDayEdition>>;
  startDate: Day;
  endDate: Day;
  sourceUrl: string;
  observedAt: Date;
  entries: LineupDayEntry[];
  actorLabel: string;
  /** Another reading of the same page may correct the days that the earlier one found. */
  sameObservation?: boolean;
  /** What the publication records beside the source and the time. */
  evidence?: Prisma.InputJsonObject;
};

/** Stores the days of the named acts with one audit entry per act and one publication. */
export async function writeLineupDays(
  tx: Prisma.TransactionClient,
  {
    edition,
    startDate,
    endDate,
    sourceUrl,
    observedAt,
    entries,
    actorLabel,
    sameObservation = false,
    evidence,
  }: WriteInput,
  checkOnly = false,
) {
  if (
    !edition.startDate ||
    !edition.endDate ||
    dateOnly(edition.startDate) !== startDate ||
    dateOnly(edition.endDate) !== endDate ||
    startDate > endDate
  ) {
    throw new Error("Reviewed date range must match the selected edition exactly");
  }
  if (!isOnOfficialSite(sourceUrl, edition.festival.officialUrl)) {
    throw new Error("Source must use the festival's official origin");
  }
  const editionArtists = new Map(edition.lineup.map(({ artist }) => [artist.slug, artist.id]));
  const announcedArtistIds = new Set(
    edition.lineup.filter(({ status }) => status === "ANNOUNCED").map(({ artistId }) => artistId),
  );
  for (const allocation of edition.lineupDays)
    editionArtists.set(allocation.artist.slug, allocation.artistId);
  const existing = new Map(edition.lineupDays.map((record) => [record.artistId, record]));
  const seen = new Set<string>();
  const changedArtistIds: string[] = [];
  for (const entry of entries) {
    const artistId = editionArtists.get(entry.artistSlug);
    if (!artistId || seen.has(artistId))
      throw new Error("Every entry must resolve to a distinct artist in this edition");
    if (entry.status === "announced" && !announcedArtistIds.has(artistId)) {
      throw new Error("An announced allocation requires an announced roster entry");
    }
    seen.add(artistId);
    const dates = [...new Set(entry.dates)].sort();
    if (
      dates.length !== entry.dates.length ||
      dates.some((date) => date < startDate || date > endDate)
    ) {
      throw new Error("Allocation dates must be distinct and within the selected edition");
    }
    const previous = existing.get(artistId);
    const status = entry.status === "cancelled" ? "CANCELLED" : "ANNOUNCED";
    const allocationContent = {
      dates,
      status,
      startDate,
      endDate,
      sourceUrl,
    };
    const priorContent = previous
      ? {
          dates: previous.dates.map(dateOnly),
          status: previous.status,
          startDate: dateOnly(previous.startDate),
          endDate: dateOnly(previous.endDate),
          sourceUrl: previous.sourceUrl,
        }
      : null;
    if (previous && JSON.stringify(priorContent) === JSON.stringify(allocationContent)) {
      // Advance the evidence fence without manufacturing a public publication.
      if (!checkOnly && observedAt > previous.observedAt) {
        await tx.editionLineupDayAllocation.update({
          where: { editionId_artistId: { editionId: edition.id, artistId } },
          data: { observedAt },
        });
      }
      continue;
    }
    const age = previous ? observedAt.getTime() - previous.observedAt.getTime() : 1;
    if (age < 0 || (age === 0 && !sameObservation)) {
      throw new Error("A changed allocation requires a newer official observation");
    }

    changedArtistIds.push(artistId);
    if (checkOnly) continue;
    const allocation = {
      dates: dates.map(toDate),
      status,
      startDate: edition.startDate,
      endDate: edition.endDate,
      sourceUrl,
      observedAt,
    } as const;
    await tx.editionLineupDayAllocation.upsert({
      where: { editionId_artistId: { editionId: edition.id, artistId } },
      create: { editionId: edition.id, artistId, ...allocation },
      update: allocation,
    });
    await tx.adminAuditEntry.create({
      data: {
        action: "lineup_day_allocation.publish",
        actorLabel,
        target: edition.id,
        resourceKey: artistId,
        beforeValue:
          priorContent && previous
            ? { ...priorContent, observedAt: previous.observedAt.toISOString() }
            : undefined,
        afterValue: { ...allocationContent, observedAt: observedAt.toISOString() },
      },
    });
  }
  const changed = changedArtistIds.length;
  if (!checkOnly && changed > 0) {
    await createPublication(await within(tx), {
      source: "ADMIN",
      sourceId: `lineup-days:${randomUUID()}`,
      festivalSlug: edition.festival.slug,
      editionId: edition.id,
      editionYear: edition.year,
      actorLabel,
      fields: ["lineupDays"],
      affectedArtistIds: changedArtistIds,
      evidence: { ...evidence, sourceUrl, observedAt: observedAt.toISOString(), changed },
      effects: {
        sourceNote: { none: "Each day allocation names its source" },
        sourceClock: { none: "Each day allocation has its own observation time" },
        festivalAlert: { none: "Line-up days have no alert" },
        playlist: { none: "The roster does not change" },
      },
    });
  }
  return changed;
}

export async function importLineupDays(db: PrismaClient, document: unknown, checkOnly = true) {
  const input = documentSchema.parse(document);
  const source = new URL(input.sourceUrl);
  if (
    source.protocol !== "https:" ||
    source.username ||
    source.password ||
    source.search ||
    source.hash
  ) {
    throw new Error("Use a public HTTPS source URL without credentials, query, or fragment");
  }
  const observedAt = new Date(input.observedAt);
  if (observedAt.getTime() > Date.now()) throw new Error("Observation cannot be in the future");

  return db.$transaction(
    async (tx) => {
      const edition = await lockLineupDayEdition(tx, {
        year: input.editionYear,
        festival: { slug: input.festivalSlug },
      });
      const changed = await writeLineupDays(
        tx,
        {
          edition,
          startDate: input.startDate,
          endDate: input.endDate,
          sourceUrl: source.href,
          observedAt,
          entries: input.entries,
          actorLabel: "reviewed-lineup-days-import",
        },
        checkOnly,
      );
      return { checkOnly, changed };
    },
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}

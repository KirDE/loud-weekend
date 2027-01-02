import { randomUUID } from "node:crypto";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { z } from "zod";
import type { Database, DatabaseReader, EnumValue } from "../database.ts";
import { listValues } from "../database-values.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { timetableEntrySchema } from "../timetables.ts";
import { createPublication } from "./publication-effects.ts";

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

type Day = z.infer<typeof day>;
type LineupDayEntry = z.infer<typeof documentSchema>["entries"][number];

/** Locks one edition and reads its acts with their present days. */
export async function lockLineupDayEdition(tx: DatabaseReader, id: string) {
  const stored = tx.orm.public.FestivalEdition.where({ id });
  await stored.select("id").forUpdate().firstOrThrow();
  const { festival, lineup, lineupDays, ...edition } = await stored
    .include("festival", (row) => row.select("slug", "officialUrl"))
    .include("lineup", (entry) =>
      entry.include("artist", (artist) => artist.select("id", "slug", "name", "aliases")),
    )
    .include("lineupDays", (day) => day.include("artist", (artist) => artist.select("slug")))
    .firstOrThrow();
  return {
    ...edition,
    festival: festival!,
    lineup: lineup.map(({ artist, ...entry }) => ({ ...entry, artist: artist! })),
    lineupDays: lineupDays.map(({ artist, dates, ...row }) => ({
      ...row,
      artist: artist!,
      dates: listValues(dates),
    })),
  };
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
  evidence?: { [key: string]: JsonValue };
};

/** Stores the days of the named acts with one audit entry per act and one publication. */
export async function writeLineupDays(
  tx: DatabaseReader,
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
  if (edition.startDate !== startDate || edition.endDate !== endDate || startDate > endDate) {
    throw new Error("Reviewed date range must match the selected edition exactly");
  }
  if (!isOnOfficialSite(sourceUrl, edition.festival.officialUrl)) {
    throw new Error("Source must use the festival's official origin");
  }
  const { AdminAuditEntry, EditionLineupDayAllocation } = tx.orm.public;
  const { id: editionId } = edition;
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
    const status: EnumValue<"LineupEntryStatus"> =
      entry.status === "cancelled" ? "CANCELLED" : "ANNOUNCED";
    const allocationContent = {
      dates,
      status,
      startDate,
      endDate,
      sourceUrl,
    };
    const priorContent = previous
      ? {
          dates: previous.dates,
          status: previous.status,
          startDate: previous.startDate,
          endDate: previous.endDate,
          sourceUrl: previous.sourceUrl,
        }
      : null;
    if (previous && JSON.stringify(priorContent) === JSON.stringify(allocationContent)) {
      // Advance the evidence fence without manufacturing a public publication.
      if (!checkOnly && observedAt > previous.observedAt) {
        await EditionLineupDayAllocation.where({ editionId, artistId }).updateAll({ observedAt });
      }
      continue;
    }
    const age = previous ? observedAt.getTime() - previous.observedAt.getTime() : 1;
    if (age < 0 || (age === 0 && !sameObservation)) {
      throw new Error("A changed allocation requires a newer official observation");
    }

    changedArtistIds.push(artistId);
    if (checkOnly) continue;
    const allocation = { ...allocationContent, observedAt };
    await EditionLineupDayAllocation.upsert({
      create: { editionId, artistId, ...allocation },
      update: allocation,
      conflictOn: ["editionId", "artistId"],
    });
    await AdminAuditEntry.create({
      action: "lineup_day_allocation.publish",
      actorLabel,
      target: editionId,
      resourceKey: artistId,
      ...(previous && {
        beforeValue: { ...priorContent, observedAt: previous.observedAt.toISOString() },
      }),
      afterValue: { ...allocationContent, observedAt: observedAt.toISOString() },
    });
  }
  const changed = changedArtistIds.length;
  if (!checkOnly && changed > 0) {
    await createPublication(tx, {
      source: "ADMIN",
      sourceId: `lineup-days:${randomUUID()}`,
      festivalSlug: edition.festival.slug,
      editionId,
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

export async function importLineupDays(database: Database, document: unknown, checkOnly = true) {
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

  return database.transaction(
    async (tx) => {
      const { id } = await tx.orm.public.FestivalEdition.where({ year: input.editionYear })
        .where((edition) => edition.festival.some({ slug: input.festivalSlug }))
        .select("id")
        .firstOrThrow();
      const edition = await lockLineupDayEdition(tx, id);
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

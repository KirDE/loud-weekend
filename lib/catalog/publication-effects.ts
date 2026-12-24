import type { CatalogPublicationSource, Prisma } from "@prisma/client";
import {
  uniqueNotificationEvents,
  type PublishedNotificationEvent,
} from "../ingestion/notification-events.ts";
import { recordArtistLineupAdditions } from "./artist-notifications.ts";

/** The writer leaves the effect out; the receipt keeps the reason. */
type NoEffect = { none: string };
export type SourceNote = { field: string; url: string; checkedAt: Date; note: string };

/** Every writer states all four. docs/ingestion-persistence.md lists the choices of each writer. */
export type PublicationEffects = {
  sourceNote: SourceNote[] | NoEffect;
  /** Time of the observation; an older one never moves the clock back. */
  sourceClock: Date | NoEffect;
  festivalAlert: PublishedNotificationEvent[] | NoEffect;
  playlist: "refresh" | NoEffect;
};

/**
 * Record one catalogue change and its effects in the caller's transaction.
 * No other code creates a publication. A changed roster always serves the followers of its new artists.
 */
export async function createPublication(
  db: Prisma.TransactionClient,
  input: {
    source: CatalogPublicationSource;
    sourceId: string;
    festivalSlug: string;
    editionId: string;
    editionYear: number;
    actorLabel: string;
    fields: string[];
    affectedArtistIds?: string[];
    previousArtistIds?: string[];
    evidence: unknown;
    effects: PublicationEffects;
  },
) {
  if (!input.fields.length) return null;
  const { festivalSlug, editionId, editionYear } = input;
  const lineupChanged = input.fields.some((field) => field === "lineup" || field === "headliners");
  const { sourceClock } = input.effects;
  let { sourceNote, festivalAlert, playlist } = input.effects;
  if (Array.isArray(sourceNote) && !sourceNote.length)
    sourceNote = { none: "The review has no note with a page that visitors can read" };
  if (Array.isArray(festivalAlert) && !festivalAlert.length)
    festivalAlert = { none: "No published change has an alert" };
  if (playlist === "refresh" && !lineupChanged) playlist = { none: "The roster does not change" };

  if (Array.isArray(sourceNote))
    await db.editionProvenance.createMany({
      data: sourceNote.map((note) => ({ editionId, ...note })),
    });
  if (sourceClock instanceof Date)
    await db.festivalEdition.updateMany({
      where: { id: editionId, sourceUpdatedAt: { lt: sourceClock } },
      data: { sourceUpdatedAt: sourceClock },
    });
  const publication = await db.catalogPublication.create({
    data: {
      source: input.source,
      sourceId: input.sourceId,
      festivalSlug,
      editionYear,
      actorLabel: input.actorLabel,
      fields: input.fields,
      affectedArtistIds: [...new Set(input.affectedArtistIds)].sort(),
      lineupChanged,
      evidence: input.evidence as Prisma.InputJsonValue,
      omittedEffects: Object.fromEntries(
        Object.entries({ sourceNote, sourceClock, festivalAlert, playlist }).flatMap(
          ([effect, value]) =>
            typeof value === "object" && "none" in value ? [[effect, value.none]] : [],
        ),
      ),
    },
  });
  if (lineupChanged && input.previousArtistIds)
    await recordArtistLineupAdditions(db, editionId, input.previousArtistIds, publication.id);
  if (playlist === "refresh")
    await db.catalogPlaylistRefresh.create({
      data: { publicationId: publication.id, festivalSlug },
    });
  if (Array.isArray(festivalAlert)) {
    if (festivalAlert.some(({ festivalId }) => festivalId !== `${festivalSlug}:${editionYear}`))
      throw new Error("Notification edition mismatch");
    await db.ingestionNotificationOutbox.createMany({
      data: uniqueNotificationEvents(festivalAlert).map((event) => ({
        publicationId: publication.id,
        dedupeKey: event.dedupeKey,
        event: event as Prisma.InputJsonValue,
      })),
    });
  }
  return { ...publication, playlistRefreshRequested: playlist === "refresh" };
}

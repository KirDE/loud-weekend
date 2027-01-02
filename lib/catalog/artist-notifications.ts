import type { Prisma } from "@prisma/client";
import { readApprovedEditionLifecycleInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import { recordChange } from "../notifications.ts";
import { absolutePublicUrl } from "../seo.ts";
import { within } from "../transaction-bridge.ts";

export async function recordArtistLineupAdditions(
  db: Prisma.TransactionClient,
  editionId: string,
  previousArtistIds: string[],
  publicationId: string,
) {
  const edition = await db.festivalEdition.findUniqueOrThrow({
    where: { id: editionId },
    include: { festival: true },
  });
  // A signed decision adds the first line-up to a dated TBA edition. The status follows in a later publication.
  const placeholder = edition.status === "TBA" && !edition.startDate;
  if (edition.recordState !== "CURRENT" || placeholder) return;
  if (await readApprovedEditionLifecycleInSnapshot(db, editionId)) return;
  const additions = await db.lineupEntry.findMany({
    where: {
      editionId,
      status: "ANNOUNCED",
      artistId: { notIn: previousArtistIds },
      artist: { identityState: "LINKED" },
    },
    include: { artist: true },
  });
  for (const { artist } of additions) {
    await recordChange(
      {
        dedupeKey: `artist-lineup:${edition.festival.slug}:${edition.year}:${artist.id}`,
        artistId: artist.id,
        festivalId: `${edition.festival.slug}:${edition.year}`,
        type: "ARTIST_ADDED",
        title: edition.festival.name,
        message: `${artist.name} — ${edition.festival.name} ${edition.year}`,
        url: absolutePublicUrl(`/festivals/${edition.festival.slug}/${edition.year}/`),
        occurredAt: new Date(),
        payload: { publicationId, editionId, artistId: artist.id },
      },
      await within(db),
    );
  }
}

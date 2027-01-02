import type { DatabaseReader } from "../database.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import { recordChange } from "../notifications.ts";
import { absolutePublicUrl } from "../seo.ts";

export async function recordArtistLineupAdditions(
  database: DatabaseReader,
  editionId: string,
  previousArtistIds: string[],
  publicationId: string,
) {
  const edition = await database.orm.public.FestivalEdition.where({ id: editionId })
    .select("year", "status", "startDate", "recordState")
    .include("festival", (festival) => festival.select("slug", "name"))
    .firstOrThrow();
  // A signed decision adds the first line-up to a dated TBA edition. The status follows in a later publication.
  const placeholder = edition.status === "TBA" && !edition.startDate;
  if (edition.recordState !== "CURRENT" || placeholder) return;
  const notices = await readApprovedEditionLifecyclesInSnapshot(database, [editionId]);
  if (notices.size) return;
  const { slug, name } = edition.festival!;
  const additions = await database.orm.public.LineupEntry.where({ editionId, status: "ANNOUNCED" })
    .where((entry) => entry.artistId.notIn(previousArtistIds))
    .where((entry) => entry.artist.some({ identityState: "LINKED" }))
    .select("artistId")
    .include("artist", (artist) => artist.select("name"))
    .all();
  for (const { artistId, artist } of additions) {
    await recordChange(
      {
        dedupeKey: `artist-lineup:${slug}:${edition.year}:${artistId}`,
        artistId,
        festivalId: `${slug}:${edition.year}`,
        type: "ARTIST_ADDED",
        title: name,
        message: `${artist!.name} — ${name} ${edition.year}`,
        url: absolutePublicUrl(`/festivals/${slug}/${edition.year}/`),
        occurredAt: new Date(),
        payload: { publicationId, editionId, artistId },
      },
      database,
    );
  }
}

import { AdminRequestError, catalogueConflict } from "../admin-request-error.ts";
import type { Database } from "../database.ts";
import { listValues } from "../database-values.ts";
import { playlistProviders, requestedProviders } from "./playlist-provider-scope.ts";
import { enqueuePlaylistRefresh, lockFestivalPlaylists } from "./playlist-queue.ts";
import { createPlaylistRequest } from "./publication-effects.ts";

/**
 * Queue the playlists of a line-up that is already published. Each provider works on the newest job of an
 * edition only, so a second job would drop an unfinished one together with its lease, hold and waiting period.
 */
export function requestPlaylistRefresh(
  database: Database,
  {
    festivalSlug,
    editionYear,
    actor,
  }: { festivalSlug: string; editionYear: number; actor: { id: string; email: string } },
) {
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, CatalogPublication, FestivalEdition } = tx.orm.public;
      await lockFestivalPlaylists(tx, festivalSlug);
      const announced = await FestivalEdition.where({ year: editionYear, recordState: "CURRENT" })
        .where((edition) => edition.festival.some({ slug: festivalSlug }))
        .where((edition) => edition.lineup.some({ status: "ANNOUNCED" }))
        .select("id")
        .first();
      if (!announced)
        throw new AdminRequestError("not_found", "No current edition with announced artists");

      const publications = await CatalogPublication.where({
        festivalSlug,
        editionYear,
        lineupChanged: true,
      })
        .orderBy([(row) => row.createdAt.desc(), (row) => row.id.desc()])
        .select("id", "fields", "evidence", "createdAt")
        .include("playlistRefresh", (job) => job.select("id", "status"))
        .all();
      const jobs = publications.flatMap(({ playlistRefresh: job, ...publication }) =>
        job ? [{ ...job, publication }] : [],
      );
      const unfinished = playlistProviders
        .map((provider) =>
          jobs.find(({ publication }) =>
            requestedProviders(publication.evidence).includes(provider),
          ),
        )
        .find((job) => job && job.status !== "SUCCEEDED");
      if (unfinished) return { status: "waiting" as const, jobId: unfinished.id };

      // A request for one provider has a receipt without fields. It is not a line-up.
      const newest = publications.find(({ fields }) => listValues(fields).length);
      if (!newest) throw catalogueConflict("This edition has no published line-up");
      const requested = jobs
        .filter(({ publication }) => publication.createdAt >= newest.createdAt)
        .flatMap(({ publication }) => requestedProviders(publication.evidence));
      const missing = playlistProviders.filter((provider) => !requested.includes(provider));
      if (newest.playlistRefresh && !missing.length)
        return { status: "finished" as const, jobId: newest.playlistRefresh.id };

      const job = newest.playlistRefresh
        ? await createPlaylistRequest(tx, {
            lineupPublicationId: newest.id,
            festivalSlug,
            editionYear,
            actorLabel: actor.email,
            providers: missing,
          })
        : await enqueuePlaylistRefresh(tx, newest.id);
      await AdminAuditEntry.create({
        actorId: actor.id,
        actorLabel: actor.email,
        action: "PLAYLIST_REFRESH_QUEUED",
        resourceKind: "FESTIVAL",
        resourceKey: festivalSlug,
        metadata: { editionYear, publicationId: job.publicationId, jobId: job.id },
      });
      return { status: "queued" as const, jobId: job.id };
    },
    { isolationLevel: "ReadCommitted" },
  );
}

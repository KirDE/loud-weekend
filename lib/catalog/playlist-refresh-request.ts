import { AdminResourceKind, Prisma, type PrismaClient } from "@prisma/client";
import { AdminRequestError, catalogueConflict } from "../admin-request-error.ts";
import { playlistProviders, requestedProviders } from "./playlist-provider-scope.ts";
import { enqueuePlaylistRefresh } from "./playlist-queue.ts";
import { createPlaylistRequest } from "./publication-effects.ts";
import { within } from "../transaction-bridge.ts";

/**
 * Queue the playlists of a line-up that is already published. Each provider works on the newest job of an
 * edition only, so a second job would drop an unfinished one together with its lease, hold and waiting period.
 */
export function requestPlaylistRefresh(
  db: PrismaClient,
  {
    festivalSlug,
    editionYear,
    actor,
  }: { festivalSlug: string; editionYear: number; actor: { id: string; email: string } },
) {
  return db.$transaction(
    async (tx) => {
      // The workers claim jobs under the same lock. The queries below see what its last owner committed.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(210, hashtext(${festivalSlug}))`;
      const announced = await tx.festivalEdition.count({
        where: {
          year: editionYear,
          recordState: "CURRENT",
          festival: { slug: festivalSlug },
          lineup: { some: { status: "ANNOUNCED" } },
        },
      });
      if (!announced)
        throw new AdminRequestError("not_found", "No current edition with announced artists");

      const lineup = { festivalSlug, editionYear, lineupChanged: true };
      const jobs = await tx.catalogPlaylistRefresh.findMany({
        where: { festivalSlug, publication: lineup },
        orderBy: [{ publication: { createdAt: "desc" } }, { id: "desc" }],
        select: {
          id: true,
          status: true,
          publication: { select: { evidence: true, createdAt: true } },
        },
      });
      const unfinished = playlistProviders
        .map((provider) =>
          jobs.find(({ publication }) =>
            requestedProviders(publication.evidence).includes(provider),
          ),
        )
        .find((job) => job && job.status !== "SUCCEEDED");
      if (unfinished) return { status: "waiting" as const, jobId: unfinished.id };

      const newest = await tx.catalogPublication.findFirst({
        // A request for one provider has a receipt without fields. It is not a line-up.
        where: { ...lineup, fields: { isEmpty: false } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, createdAt: true, playlistRefresh: { select: { id: true } } },
      });
      if (!newest) throw catalogueConflict("This edition has no published line-up");
      const requested = jobs
        .filter(({ publication }) => publication.createdAt >= newest.createdAt)
        .flatMap(({ publication }) => requestedProviders(publication.evidence));
      const missing = playlistProviders.filter((provider) => !requested.includes(provider));
      if (newest.playlistRefresh && !missing.length)
        return { status: "finished" as const, jobId: newest.playlistRefresh.id };

      const job = newest.playlistRefresh
        ? await createPlaylistRequest(await within(tx), {
            lineupPublicationId: newest.id,
            festivalSlug,
            editionYear,
            actorLabel: actor.email,
            providers: missing,
          })
        : await enqueuePlaylistRefresh(tx, newest.id);
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "PLAYLIST_REFRESH_QUEUED",
          resourceKind: AdminResourceKind.FESTIVAL,
          resourceKey: festivalSlug,
          metadata: { editionYear, publicationId: job.publicationId, jobId: job.id },
        },
      });
      return { status: "queued" as const, jobId: job.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

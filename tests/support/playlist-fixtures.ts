import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { PlaylistLease } from "../../lib/catalog/playlist-queue.ts";

/** Gives one job a live lease, for tests of the code that needs a lease.
 * Tests of claims, expiry and retries run the provider worker instead.
 */
export async function leasePlaylistJob(db: PrismaClient, id: string, ttlMs = 120_000) {
  const [lease] = await db.$queryRaw<PlaylistLease[]>`
    WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
    UPDATE "CatalogPlaylistRefresh" AS job
    SET status = 'RUNNING', attempts = job.attempts + 1, "leaseOwner" = ${randomUUID()},
        "startedAt" = stamp.now, "leaseExpiresAt" = stamp.now + ${ttlMs} * interval '1 millisecond'
    FROM stamp
    WHERE job.id = ${id}
    RETURNING job.id, job."publicationId", job."festivalSlug", job.attempts,
              job."leaseOwner", job."leaseExpiresAt"`;
  return lease;
}

/** Close the jobs and delete the festivals of one suite. Call it before and after the test. */
export async function removePlaylistFixtures(db: PrismaClient, slugPrefix: string) {
  // Queue history/publications remain append-only in the disposable DB. The worker claims the
  // oldest open job first, so a job from an aborted run would take the place of the new one.
  await db.catalogPlaylistRefresh.updateMany({
    where: { festivalSlug: { startsWith: slugPrefix } },
    data: { status: "SUCCEEDED", leaseOwner: null, leaseExpiresAt: null },
  });
  await db.festival.deleteMany({ where: { slug: { startsWith: slugPrefix } } });
}

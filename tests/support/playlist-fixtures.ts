import type { PrismaClient } from "@prisma/client";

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

import { requestedProviders } from "./playlist-provider-scope.ts";
import { Prisma, type PrismaClient } from "@prisma/client";

// Shared protocol for the independent worker. existing rows require explicit reconciliation.
export type PlaylistLease = {
  id: string;
  publicationId: string;
  festivalSlug: string;
  attempts: number;
  leaseOwner: string;
  leaseExpiresAt: Date;
};
export type PlaylistClaimCursor = { requestedAt: Date; id: string };
export type PlaylistClaimPage =
  | { claim: PlaylistLease; nextCursor: null }
  | { claim: null; nextCursor: PlaylistClaimCursor | null };

/** A newer staged Spotify plan supersedes old content even if YouTube is pending. */
export async function isSpotifyPlanSuperseded(
  db: PrismaClient | Prisma.TransactionClient,
  claim: Pick<PlaylistLease, "festivalSlug" | "publicationId">,
) {
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: claim.publicationId },
    select: { createdAt: true, editionYear: true },
  });
  const newer = await db.catalogPlaylistRefresh.findMany({
    where: {
      festivalSlug: claim.festivalSlug,
      desiredPlan: { not: Prisma.DbNull },
      publication: {
        editionYear: publication.editionYear,
        createdAt: { gt: publication.createdAt },
      },
    },
    select: { publication: { select: { evidence: true } } },
  });
  return newer.some((job) => requestedProviders(job.publication.evidence).includes("spotify"));
}
export async function assertSpotifyPlanCurrent(
  db: PrismaClient | Prisma.TransactionClient,
  claim: Pick<PlaylistLease, "festivalSlug" | "publicationId">,
) {
  if (await isSpotifyPlanSuperseded(db, claim)) throw new Error("Spotify plan superseded");
}
const CLAIM_PAGE_SIZE = 16;
const MAX_LEASE_LIFETIME_MS = 7_200_000;

function validate(owner: string, ttlMs: number) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner))
    throw new Error("Invalid playlist lease owner");
  if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 3_600_000)
    throw new Error("Invalid playlist lease duration");
}

// The publication is the dedupe key: repeated enqueue is a no-op. Publication
// and initial queue row are normally inserted in one transaction by publication.ts.
export async function enqueuePlaylistRefresh(
  db: PrismaClient | Prisma.TransactionClient,
  publicationId: string,
) {
  const publication = await db.catalogPublication.findUnique({
    where: { id: publicationId },
    select: { festivalSlug: true, lineupChanged: true },
  });
  if (!publication?.lineupChanged) throw new Error("Playlist queue requires a lineup publication");
  await db.catalogPlaylistRefresh.createMany({
    data: [{ publicationId, festivalSlug: publication.festivalSlug }],
    skipDuplicates: true,
  });
  return db.catalogPlaylistRefresh.findUniqueOrThrow({ where: { publicationId } });
}

// Each call examines at most one page in one transaction. On contention,
// pass nextCursor to the next call. Null nextCursor means the scan is exhausted;
// start again from the beginning on the next poll or after a successful claim.
// This is a scan position, not a durable queue offset: changes behind it are
// found on the next poll. No loop spans multiple pages inside Prisma's tx.
// Read a bounded page of distinct festivals before taking any advisory locks.
// Filtering with pg_try_advisory_xact_lock before ORDER BY/LIMIT could lock
// every eligible festival, so only call it for one chosen festival at a time.
// Eligibility and timestamps use the live DB clock, including after locks;
// transaction-start CURRENT_TIMESTAMP would be stale after contention.
// The optional hook is used to synchronize transaction-boundary E2E tests.
export async function claimPlaylistRefresh(
  db: PrismaClient,
  input: { owner: string; ttlMs: number; cursor?: PlaylistClaimCursor | null },
  afterFestivalLock?: (festivalSlug: string) => Promise<void>,
): Promise<PlaylistClaimPage> {
  validate(input.owner, input.ttlMs);
  if (
    input.cursor &&
    (!(input.cursor.requestedAt instanceof Date) ||
      !Number.isFinite(input.cursor.requestedAt.getTime()) ||
      typeof input.cursor.id !== "string" ||
      !/^[a-z0-9]{20,40}$/.test(input.cursor.id))
  ) {
    throw new Error("Invalid playlist claim cursor");
  }
  return db.$transaction(
    async (tx) => {
      let cursor = input.cursor ?? null;
      // DISTINCT ON runs before keyset pagination: even thousands of jobs
      // for the oldest festival use just one of the 16 candidate slots.
      const after: Prisma.Sql = cursor
        ? Prisma.sql`WHERE (candidate."requestedAt", candidate.id) > (${cursor.requestedAt}, ${cursor.id})`
        : Prisma.empty;
      const candidates: { id: string; festivalSlug: string; requestedAt: Date }[] =
        await tx.$queryRaw`

      SELECT candidate.id, candidate."festivalSlug", candidate."requestedAt"
      FROM (
        SELECT DISTINCT ON (job."festivalSlug") job.id, job."festivalSlug",
job."requestedAt"
        FROM "CatalogPlaylistRefresh" AS job
        JOIN "CatalogPublication" AS publication ON publication.id = job."publicationId"
        WHERE publication."festivalSlug" = job."festivalSlug" AND publication."lineupChanged"
= true
          AND (job.status = 'PENDING'
            OR (job.status = 'FAILED' AND job."retryAt" <= (clock_timestamp()
AT TIME ZONE 'UTC'))
            OR (job.status = 'RUNNING' AND job."leaseOwner" IS NOT NULL
AND job."leaseExpiresAt" IS NOT NULL AND job."startedAt" IS NOT NULL
              AND (job."leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE
'UTC')
                OR job."startedAt" +
${MAX_LEASE_LIFETIME_MS}
 * interval '1 millisecond' <= (clock_timestamp() AT TIME ZONE 'UTC'))))
          AND NOT EXISTS (
            SELECT 1 FROM "CatalogPlaylistRefresh" AS sibling
            WHERE sibling."festivalSlug" = job."festivalSlug"
              AND sibling.id <> job.id AND sibling.status = 'RUNNING'
          )
        ORDER BY job."festivalSlug", job."requestedAt", job.id
      ) AS candidate

${after}

      ORDER BY candidate."requestedAt", candidate.id
      LIMIT
${CLAIM_PAGE_SIZE}


`;
      if (!candidates.length) return { claim: null, nextCursor: null };
      for (const candidate of candidates) {
        cursor = { requestedAt: candidate.requestedAt, id: candidate.id };
        const [{ acquired }] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(210, hashtext(${candidate.festivalSlug})) AS acquired
      `;
        if (!acquired) continue;
        await afterFestivalLock?.(candidate.festivalSlug);
        // New READ COMMITTED statement snapshot after the festival lock.
        // The row lock guards UPDATE; any RUNNING sibling (even expired or
        // unleased existing rows) blocks another job in the same festival.
        const jobs = await tx.$queryRaw<{ id: string }[]>`

        SELECT job.id FROM "CatalogPlaylistRefresh" AS job
        JOIN "CatalogPublication" AS publication ON publication.id = job."publicationId"
        WHERE publication."festivalSlug" = job."festivalSlug" AND publication."lineupChanged"
= true
          AND job."festivalSlug" =
${candidate.festivalSlug}

          AND (job.status = 'PENDING'
            OR (job.status = 'FAILED' AND job."retryAt" <= (clock_timestamp()
AT TIME ZONE 'UTC'))
            OR (job.status = 'RUNNING' AND job."leaseOwner" IS NOT NULL
AND job."leaseExpiresAt" IS NOT NULL AND job."startedAt" IS NOT NULL
              AND (job."leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE
'UTC')
                OR job."startedAt" +
${MAX_LEASE_LIFETIME_MS}
 * interval '1 millisecond' <= (clock_timestamp() AT TIME ZONE 'UTC'))))
          AND NOT EXISTS (
            SELECT 1 FROM "CatalogPlaylistRefresh" AS sibling
            WHERE sibling."festivalSlug" = job."festivalSlug"
              AND sibling.id <> job.id AND sibling.status = 'RUNNING'
          )
        ORDER BY job."requestedAt", job.id
        LIMIT 1 FOR UPDATE OF job SKIP LOCKED

`;
        if (!jobs.length) continue;
        const rows = await tx.$queryRaw<PlaylistLease[]>`
        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
        UPDATE "CatalogPlaylistRefresh" AS job
          SET status = 'RUNNING', attempts = job.attempts + 1,
              "leaseOwner" = ${input.owner}, "leaseExpiresAt" = stamp.now + ${input.ttlMs} * interval '1 millisecond',
              "startedAt" = stamp.now, "completedAt" = NULL, "retryAt" = NULL,
              "lastError" = NULL, "updatedAt" = stamp.now
        FROM stamp
        WHERE job.id = ${jobs[0].id}
        RETURNING job.id, job."publicationId", job."festivalSlug", job.attempts,
                  job."leaseOwner", job."leaseExpiresAt"
      `;
        if (rows[0]) return { claim: rows[0], nextCursor: null };
      }
      return { claim: null, nextCursor: candidates.length === CLAIM_PAGE_SIZE ? cursor : null };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

export class PlaylistLeaseLostError extends Error {
  constructor() {
    super("Playlist lease is no longer active");
    this.name = "PlaylistLeaseLostError";
  }
}

function validateLease(claim: PlaylistLease) {
  validate(claim.leaseOwner, 1_000);
  if (!(claim.leaseExpiresAt instanceof Date) || !Number.isFinite(claim.leaseExpiresAt.getTime()))
    throw new Error("Invalid playlist lease time");
  if (
    !claim.id ||
    !claim.publicationId ||
    !claim.festivalSlug ||
    !Number.isSafeInteger(claim.attempts) ||
    claim.attempts < 1
  ) {
    throw new Error("Invalid playlist lease identity");
  }
}

// Lock in the same order as claim: festival, then job. Check DB time in a
// separate statement AFTER acquiring the row lock (including any lock wait).
async function lockPlaylistLease(tx: Prisma.TransactionClient, claim: PlaylistLease) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(210, hashtext(${claim.festivalSlug}))`;
  await tx.$queryRaw`SELECT id FROM "CatalogPlaylistRefresh" WHERE id = ${claim.id} FOR UPDATE`;
  await requirePlaylistLease(tx, claim);
}

async function requirePlaylistLease(tx: Prisma.TransactionClient, claim: PlaylistLease) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT job.id FROM "CatalogPlaylistRefresh" AS job
    JOIN "CatalogPublication" AS publication ON publication.id = job."publicationId"
    WHERE job.id = ${claim.id} AND job."publicationId" = ${claim.publicationId}
      AND job."festivalSlug" = ${claim.festivalSlug}
      AND publication."festivalSlug" = ${claim.festivalSlug} AND publication."lineupChanged" = true
      AND job.status = 'RUNNING' AND job."leaseOwner" = ${claim.leaseOwner}
      AND job.attempts = ${claim.attempts}
      AND job."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      AND job."startedAt" + ${MAX_LEASE_LIFETIME_MS} * interval '1 millisecond' > (clock_timestamp() AT TIME ZONE 'UTC')
      AND NOT EXISTS (
        SELECT 1 FROM "CatalogPlaylistRefresh" AS sibling
        WHERE sibling."festivalSlug" = job."festivalSlug" AND sibling.id <> job.id AND sibling.status = 'RUNNING'
      )
  `;
  if (rows.length !== 1) throw new PlaylistLeaseLostError();
}

// For the check immediately before an external call. The lock ends on return;
// this cannot revoke a Spotify call in flight or guarantee exactly-once effects.
export async function assertPlaylistRefreshLease(
  db: PrismaClient,
  claim: PlaylistLease,
): Promise<void> {
  validateLease(claim);
  await db.$transaction((tx) => lockPlaylistLease(tx, claim), {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  });
}

// Trusted DB-only callback: use ONLY tx and scope for this publication's
// catalog playlist writes. No external calls or queue mutations inside it.
// All writes roll back if ownership/expiry fails, including after the callback.
export async function commitPlaylistRefresh<T>(
  db: PrismaClient,
  claim: PlaylistLease,
  write: (
    tx: Prisma.TransactionClient,
    scope: { festivalSlug: string; editionYear: number; publicationId: string },
  ) => Promise<T>,
): Promise<T> {
  validateLease(claim);
  return db.$transaction(
    async (tx) => {
      await lockPlaylistLease(tx, claim);
      const publication = await tx.catalogPublication.findUniqueOrThrow({
        where: { id: claim.publicationId },
        select: { editionYear: true },
      });
      const result = await write(tx, {
        festivalSlug: claim.festivalSlug,
        editionYear: publication.editionYear,
        publicationId: claim.publicationId,
      });
      await requirePlaylistLease(tx, claim);
      const count = await tx.$executeRaw`
      WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
      UPDATE "CatalogPlaylistRefresh" AS job SET status = 'SUCCEEDED', "completedAt" = stamp.now,
        "updatedAt" = stamp.now, "leaseOwner" = NULL, "leaseExpiresAt" = NULL, "retryAt" = NULL
      FROM stamp
      WHERE job.id = ${claim.id}
        AND job."leaseExpiresAt" > stamp.now
        AND job."startedAt" + ${MAX_LEASE_LIFETIME_MS} * interval '1 millisecond' > stamp.now
    `;
      if (count !== 1) throw new PlaylistLeaseLostError();
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

// Completion changes state once. Repeats return false; commit repeats throw
// lease loss before calling write. Neither infers ownership from terminal status.
export async function finishPlaylistRefresh(
  db: PrismaClient,
  claim: PlaylistLease,
  outcome: "SUCCEEDED" | "FAILED",
  options: { quotaCheckpoint?: boolean; readbackCheckpoint?: boolean } = {},
) {
  validateLease(claim);
  if (outcome !== "SUCCEEDED" && outcome !== "FAILED")
    throw new Error("Invalid playlist completion outcome");
  // Failed attempts cannot hot-loop; backoff starts at DB completion time.
  // A bounded local provider budget is a safe checkpoint, not a new provider
  // failure. Keep ordinary/ambiguous failures on their existing backoff.
  const retryDelayMs =
    options.quotaCheckpoint || options.readbackCheckpoint
      ? 60_000
      : Math.min(86_400_000, 60_000 * 2 ** Math.min(11, Math.max(0, claim.attempts - 1)));
  try {
    return await db.$transaction(
      async (tx) => {
        await lockPlaylistLease(tx, claim);
        const count = await tx.$executeRaw`

        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE
'UTC' AS now)
        UPDATE "CatalogPlaylistRefresh" AS job SET status =
${outcome}
::"CatalogPlaylistRefreshStatus",
          "completedAt" = stamp.now, "updatedAt" = stamp.now,
          "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
          "retryAt" = CASE WHEN
${outcome}
 = 'FAILED' THEN stamp.now +
${retryDelayMs}
 * interval '1 millisecond' ELSE NULL END
        FROM stamp
        WHERE job.id =
${claim.id}
 AND job."leaseExpiresAt" > stamp.now
          AND job."startedAt" +
${MAX_LEASE_LIFETIME_MS}
 * interval '1 millisecond' > stamp.now

`;
        if (count !== 1) throw new PlaylistLeaseLostError();
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  } catch (error) {
    if (error instanceof PlaylistLeaseLostError) return false;
    throw error;
  }
}

// Renewal never changes startedAt or attempts. Expired work requires a new
// claim; no heartbeat can keep one attempt alive beyond two hours.
export async function renewPlaylistRefreshLease(
  db: PrismaClient,
  claim: PlaylistLease,
  ttlMs: number,
): Promise<PlaylistLease> {
  validateLease(claim);
  validate(claim.leaseOwner, ttlMs);
  return db.$transaction(
    async (tx) => {
      await lockPlaylistLease(tx, claim);
      const rows = await tx.$queryRaw<PlaylistLease[]>`
      WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
      UPDATE "CatalogPlaylistRefresh" AS job
      SET "leaseExpiresAt" = LEAST(job."startedAt" + ${MAX_LEASE_LIFETIME_MS} * interval '1 millisecond',
            GREATEST(job."leaseExpiresAt", stamp.now + ${ttlMs} * interval '1 millisecond')),
          "updatedAt" = stamp.now
      FROM stamp
      WHERE job.id = ${claim.id} AND job."leaseExpiresAt" > stamp.now
        AND job."startedAt" + ${MAX_LEASE_LIFETIME_MS} * interval '1 millisecond' > stamp.now
      RETURNING job.id, job."publicationId", job."festivalSlug", job.attempts,
                job."leaseOwner", job."leaseExpiresAt"
    `;
      if (rows.length !== 1) throw new PlaylistLeaseLostError();
      return rows[0];
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

// Persist a provider plan before any effects. Retry reuses it after an ambiguous
// write instead of selecting different tracks from changing external searches.
export async function stagePlaylistPlan(
  db: PrismaClient,
  claim: PlaylistLease,
  plan: Prisma.InputJsonValue,
) {
  validateLease(claim);
  return db.$transaction(
    async (tx) => {
      await lockPlaylistLease(tx, claim);
      const [row] = await tx.$queryRaw<
        { desiredPlan: Prisma.JsonValue | null }[]
      >`SELECT "desiredPlan" FROM "CatalogPlaylistRefresh" WHERE id = ${claim.id}`;
      if (row.desiredPlan !== null) return row.desiredPlan;
      await tx.$executeRaw`
UPDATE "CatalogPlaylistRefresh" SET "desiredPlan" =
${JSON.stringify(plan)}
::jsonb WHERE id =
${claim.id}

`;
      await requirePlaylistLease(tx, claim);
      return plan;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

// DB-only provider checkpoints: unlike commitPlaylistRefresh, this does not
// complete the job. Every checkpoint rolls back if the lease expires during it.
export async function withPlaylistRefreshLease<T>(
  db: PrismaClient,
  claim: PlaylistLease,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  validateLease(claim);
  return db.$transaction(
    async (tx) => {
      await lockPlaylistLease(tx, claim);
      const result = await write(tx);
      await requirePlaylistLease(tx, claim);
      return result;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

export type SpotifyCreation = { marker: string; sent: boolean; playlistId: string | null };

// A reservation is committed BEFORE the non-idempotent create call. Absence on
// discovery after an unknown outcome is not evidence that resending is safe.
export async function spotifyCreationState(
  db: PrismaClient,
  claim: PlaylistLease,
  action: "read" | "reserve" | "bind",
  expectedUrl: string,
  playlistId?: string,
): Promise<SpotifyCreation> {
  validateLease(claim);
  if (
    !["read", "reserve", "bind"].includes(action) ||
    !["", "NEW"].includes(expectedUrl) ||
    (action === "bind" && !/^[A-Za-z0-9]{22}$/.test(playlistId ?? ""))
  )
    throw new Error("Invalid creation state request");
  return db.$transaction(
    async (tx) => {
      await lockPlaylistLease(tx, claim);
      await assertSpotifyPlanCurrent(tx, claim);
      const publication = await tx.catalogPublication.findUniqueOrThrow({
        where: { id: claim.publicationId },
      });
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: {
          year: publication.editionYear,
          recordState: "CURRENT",
          festival: { slug: claim.festivalSlug },
        },
      });
      const binding = await tx.festivalPlaylist.findUnique({
        where: { editionId_provider: { editionId: edition.id, provider: "spotify" } },
      });
      if ((binding?.url ?? "") !== expectedUrl) throw new Error("Playlist binding changed");
      // Intent belongs to the edition, across jobs/publications. A newer queued
      // lineup must also recover an older job's ambiguous create, never create a
      // second playlist. The festival advisory lock serializes these reservations.
      const [row] = await tx.$queryRaw<{ id: string; spotifyCreation: SpotifyCreation }[]>`
      SELECT job.id, job."spotifyCreation" FROM "CatalogPlaylistRefresh" AS job
      JOIN "CatalogPublication" AS publication ON publication.id = job."publicationId"
      WHERE job."festivalSlug" = ${claim.festivalSlug} AND publication."editionYear" = ${publication.editionYear}
        AND job."spotifyCreation" IS NOT NULL
      ORDER BY job."requestedAt", job.id LIMIT 1 FOR UPDATE OF job
    `;
      const state = row?.spotifyCreation ?? {
        marker: `festival-radar:${claim.id}`,
        sent: false,
        playlistId: null,
      };
      if (action === "reserve") {
        if (state.sent) throw new Error("Creation already sent; reconcile unknown outcome");
        state.sent = true;
      } else if (action === "bind") {
        if (!state.sent || (state.playlistId && state.playlistId !== playlistId))
          throw new Error("Creation identity mismatch");
        state.playlistId = playlistId!;
      }
      if (action !== "read")
        await tx.$executeRaw`
UPDATE "CatalogPlaylistRefresh" SET "spotifyCreation" =
${JSON.stringify(state)}
::jsonb WHERE id =
${row?.id ?? claim.id}
 OR id =
${claim.id}

`;
      await requirePlaylistLease(tx, claim);
      return state;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  );
}

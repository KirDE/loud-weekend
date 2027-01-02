import { and } from "@prisma/orm-postgres/orm-client";
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import type { Database, DatabaseReader, Row } from "../database.ts";
import { requestedProviders, type PlaylistProvider } from "./playlist-provider-scope.ts";

// Shared protocol for the independent worker. existing rows require explicit reconciliation.
export type PlaylistLease = {
  id: string;
  publicationId: string;
  festivalSlug: string;
  attempts: number;
  leaseOwner: string;
  leaseExpiresAt: Date;
};

/** All work on the playlists of a festival waits for this lock. The next query sees what its last owner stored. */
export async function lockFestivalPlaylists(tx: DatabaseReader, festivalSlug: string) {
  const lock = tx.raw.sql`SELECT pg_advisory_xact_lock(210, hashtext(${festivalSlug}))`;
  await tx.execute(lock.affectedCount().build());
}

/** The time of the database, which decides about every lease. */
export async function databaseTime(reader: DatabaseReader) {
  const time = reader.raw.sql`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`;
  const [{ now }] = await reader.query(time.returnsRow({ now: "pg/timestamp-date@1" }).build());
  return now;
}

/** The current edition of a publication and its stored playlist. */
export async function playlistBinding(
  { orm }: DatabaseReader,
  slug: string,
  year: number,
  provider: PlaylistProvider,
) {
  const { FestivalEdition, FestivalPlaylist } = orm.public;
  const { id: editionId } = await FestivalEdition.where({ year, recordState: "CURRENT" })
    .where((edition) => edition.festival.some({ slug }))
    .select("id")
    .firstOrThrow();
  return { editionId, playlist: await FestivalPlaylist.where({ editionId, provider }).first() };
}

/** Whether a later publication of the edition already has a plan for this provider. */
export async function hasNewerPlan(
  { orm }: DatabaseReader,
  festivalSlug: string,
  { createdAt, editionYear }: Pick<Row<"CatalogPublication">, "createdAt" | "editionYear">,
  provider: PlaylistProvider,
) {
  const plan = provider === "spotify" ? "desiredPlan" : "youtubePlan";
  const newer = await orm.public.CatalogPublication.where({ editionYear })
    .where((publication) => publication.createdAt.gt(createdAt))
    .where((publication) =>
      publication.playlistRefresh.some((job) =>
        and(job.festivalSlug.eq(festivalSlug), job[plan].isNotNull()),
      ),
    )
    .select("evidence")
    .all();
  return newer.some(({ evidence }) => requestedProviders(evidence).includes(provider));
}

/** A newer staged Spotify plan supersedes old content even if YouTube is pending. */
export async function isSpotifyPlanSuperseded(
  reader: DatabaseReader,
  claim: Pick<PlaylistLease, "festivalSlug" | "publicationId">,
) {
  const publication = await reader.orm.public.CatalogPublication.where({ id: claim.publicationId })
    .select("createdAt", "editionYear")
    .firstOrThrow();
  return hasNewerPlan(reader, claim.festivalSlug, publication, "spotify");
}
export async function assertSpotifyPlanCurrent(
  reader: DatabaseReader,
  claim: Pick<PlaylistLease, "festivalSlug" | "publicationId">,
) {
  if (await isSpotifyPlanSuperseded(reader, claim)) throw new Error("Spotify plan superseded");
}
const MAX_LEASE_LIFETIME_MS = 7_200_000;
const readCommitted = { isolationLevel: "ReadCommitted" } as const;

function validate(owner: string, ttlMs: number) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner))
    throw new Error("Invalid playlist lease owner");
  if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 3_600_000)
    throw new Error("Invalid playlist lease duration");
}

// The publication is the dedupe key: repeated enqueue is a no-op. Publication
// and initial queue row are normally inserted in one transaction by publication.ts.
export async function enqueuePlaylistRefresh({ orm }: DatabaseReader, publicationId: string) {
  const { CatalogPlaylistRefresh, CatalogPublication } = orm.public;
  const publication = await CatalogPublication.where({ id: publicationId })
    .select("festivalSlug", "lineupChanged")
    .first();
  if (!publication?.lineupChanged) throw new Error("Playlist queue requires a lineup publication");
  const { festivalSlug } = publication;
  await CatalogPlaylistRefresh.createAndCount([{ publicationId, festivalSlug }], {
    onConflict: "skip",
  });
  return CatalogPlaylistRefresh.where({ publicationId }).firstOrThrow();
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
async function lockPlaylistLease(tx: DatabaseReader, claim: PlaylistLease) {
  await lockFestivalPlaylists(tx, claim.festivalSlug);
  await tx.orm.public.CatalogPlaylistRefresh.where({ id: claim.id })
    .select("id")
    .forUpdate()
    .first();
  await requirePlaylistLease(tx, claim);
}

async function requirePlaylistLease(tx: DatabaseReader, claim: PlaylistLease) {
  const held = tx.raw.sql`
    SELECT job.id FROM "CatalogPlaylistRefresh" AS job
    JOIN "CatalogPublication" AS publication ON publication.id = job."publicationId"
    WHERE job.id = ${claim.id} AND job."publicationId" = ${claim.publicationId}
      AND job."festivalSlug" = ${claim.festivalSlug}
      AND publication."festivalSlug" = ${claim.festivalSlug} AND publication."lineupChanged" = true
      AND job.status = 'RUNNING' AND job."leaseOwner" = ${claim.leaseOwner}
      AND job.attempts = ${claim.attempts}::int
      AND job."leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      AND job."startedAt" + ${MAX_LEASE_LIFETIME_MS}::int * interval '1 millisecond'
        > (clock_timestamp() AT TIME ZONE 'UTC')
      AND NOT EXISTS (
        SELECT 1 FROM "CatalogPlaylistRefresh" AS sibling
        WHERE sibling."festivalSlug" = job."festivalSlug" AND sibling.id <> job.id AND sibling.status = 'RUNNING'
      )`;
  const rows = await tx.query(held.returnsRow({ id: "pg/text@1" }).build());
  if (rows.length !== 1) throw new PlaylistLeaseLostError();
}

// For the check immediately before an external call. The lock ends on return;
// this cannot revoke a Spotify call in flight or guarantee exactly-once effects.
export async function assertPlaylistRefreshLease(
  database: Database,
  claim: PlaylistLease,
): Promise<void> {
  validateLease(claim);
  await database.transaction((tx) => lockPlaylistLease(tx, claim), readCommitted);
}

// Renewal never changes startedAt or attempts. Expired work requires a new
// claim; no heartbeat can keep one attempt alive beyond two hours.
export async function renewPlaylistRefreshLease(
  database: Database,
  claim: PlaylistLease,
  ttlMs: number,
): Promise<PlaylistLease> {
  validateLease(claim);
  validate(claim.leaseOwner, ttlMs);
  return database.transaction(async (tx) => {
    await lockPlaylistLease(tx, claim);
    const renew = tx.raw.sql`
        WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now)
        UPDATE "CatalogPlaylistRefresh" AS job
        SET "leaseExpiresAt" = LEAST(
              job."startedAt" + ${MAX_LEASE_LIFETIME_MS}::int * interval '1 millisecond',
              GREATEST(job."leaseExpiresAt", stamp.now + ${ttlMs}::int * interval '1 millisecond')),
            "updatedAt" = stamp.now
        FROM stamp
        WHERE job.id = ${claim.id} AND job."leaseExpiresAt" > stamp.now
          AND job."startedAt" + ${MAX_LEASE_LIFETIME_MS}::int * interval '1 millisecond' > stamp.now
        RETURNING job."leaseExpiresAt"`;
    const rows = await tx.query(
      renew.returnsRow({ leaseExpiresAt: "pg/timestamp-date@1" }).build(),
    );
    if (rows.length !== 1) throw new PlaylistLeaseLostError();
    return { ...claim, ...rows[0] };
  }, readCommitted);
}

// Persist a provider plan before any effects. Retry reuses it after an ambiguous
// write instead of selecting different tracks from changing external searches.
export async function stagePlaylistPlan(database: Database, claim: PlaylistLease, plan: JsonValue) {
  validateLease(claim);
  return database.transaction(async (tx) => {
    await lockPlaylistLease(tx, claim);
    const job = tx.orm.public.CatalogPlaylistRefresh.where({ id: claim.id });
    const { desiredPlan } = await job.select("desiredPlan").firstOrThrow();
    if (desiredPlan !== null) return desiredPlan;
    await job.updateAll({ desiredPlan: plan });
    await requirePlaylistLease(tx, claim);
    return plan;
  }, readCommitted);
}

// DB-only provider checkpoints: use only tx, no external calls. The job stays open.
// Every checkpoint rolls back if the lease expires during it.
export async function withPlaylistRefreshLease<T>(
  database: Database,
  claim: PlaylistLease,
  write: (tx: DatabaseReader) => Promise<T>,
): Promise<T> {
  validateLease(claim);
  return database.transaction(async (tx) => {
    await lockPlaylistLease(tx, claim);
    const result = await write(tx);
    await requirePlaylistLease(tx, claim);
    return result;
  }, readCommitted);
}

export type SpotifyCreation = {
  marker: string;
  sent: boolean;
  playlistId: string | null;
  lastRejectedStatus?: number;
};

// A reservation is committed BEFORE the non-idempotent create call. Absence on
// discovery after an unknown outcome is not evidence that resending is safe.
// Only a refusal that Spotify sent as the answer to the call releases it.
export async function spotifyCreationState(
  database: Database,
  claim: PlaylistLease,
  action: "read" | "reserve" | "bind" | "create-rejected",
  expectedUrl: string,
  value?: string, // The playlist ID to bind or the HTTP status of the refusal.
): Promise<SpotifyCreation> {
  validateLease(claim);
  if (
    !["read", "reserve", "bind", "create-rejected"].includes(action) ||
    !["", "NEW"].includes(expectedUrl) ||
    (action === "bind" && !/^[A-Za-z0-9]{22}$/.test(value ?? "")) ||
    (action === "create-rejected" && !["400", "401", "403", "404", "429"].includes(value ?? ""))
  )
    throw new Error("Invalid creation state request");
  return database.transaction(async (tx) => {
    await lockPlaylistLease(tx, claim);
    await assertSpotifyPlanCurrent(tx, claim);
    const { CatalogPlaylistRefresh, CatalogPublication } = tx.orm.public;
    const { editionYear } = await CatalogPublication.where({ id: claim.publicationId })
      .select("editionYear")
      .firstOrThrow();
    const { playlist } = await playlistBinding(tx, claim.festivalSlug, editionYear, "spotify");
    if ((playlist?.url ?? "") !== expectedUrl) throw new Error("Playlist binding changed");
    // Intent belongs to the edition, across jobs/publications. A newer queued
    // lineup must also recover an older job's ambiguous create, never create a
    // second playlist. The festival advisory lock serializes these reservations.
    const row = await CatalogPlaylistRefresh.where({ festivalSlug: claim.festivalSlug })
      .where((job) => job.spotifyCreation.isNotNull())
      .where((job) => job.publication.some({ editionYear }))
      .orderBy([(job) => job.requestedAt.asc(), (job) => job.id.asc()])
      .select("id", "spotifyCreation")
      .first();
    const state = (row?.spotifyCreation as SpotifyCreation | undefined) ?? {
      marker: `festival-radar:${claim.id}`,
      sent: false,
      playlistId: null,
    };
    if (action === "reserve") {
      if (state.sent) throw new Error("Creation already sent; reconcile unknown outcome");
      state.sent = true;
    } else if (action === "bind") {
      if (!state.sent || (state.playlistId && state.playlistId !== value))
        throw new Error("Creation identity mismatch");
      state.playlistId = value!;
    } else if (action === "create-rejected") {
      if (!state.sent || state.playlistId) throw new Error("No open creation to release");
      state.sent = false;
      state.lastRejectedStatus = Number(value);
    }
    if (action !== "read")
      await CatalogPlaylistRefresh.where((job) =>
        job.id.in([row?.id ?? claim.id, claim.id]),
      ).updateAll({ spotifyCreation: state });
    await requirePlaylistLease(tx, claim);
    return state;
  }, readCommitted);
}

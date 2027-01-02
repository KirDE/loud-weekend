/** Independent provider scheduling; original job owns plans, identities and write intents.
 * Provider states never clear an intent, alter another provider's retry, or adopt an archive.
 * The shared parent lease deliberately serializes providers of the SAME festival.
 */
import { prunePlaylistDiscovery } from "./playlist-discovery.ts";
import { randomUUID } from "node:crypto";
import { databaseTime, type Database, type DatabaseReader, type Row } from "../database.ts";
import {
  assertPlaylistRefreshLease,
  isSpotifyPlanSuperseded,
  lockFestivalPlaylists,
  renewPlaylistRefreshLease,
  type PlaylistLease,
} from "./playlist-queue.ts";
import { readStates } from "./operational-state.ts";
import {
  isPlaylistRefreshFailure,
  isSavedProgress,
  playlistFailure,
  youtubeHoldReasons,
  type PlaylistStage,
} from "./playlist-failure.ts";
import {
  playlistProviders,
  requestedProviders,
  type PlaylistProvider,
} from "./playlist-provider-scope.ts";
import { isProviderPaused, pauseProvider, pauseUntilQuotaReset } from "./provider-pause.ts";
export { requestedProviders, type PlaylistProvider } from "./playlist-provider-scope.ts";
/** The columns of a job that a provider changes while it holds the job. */
type Schedule = Pick<
  Row<"CatalogPlaylistRefresh">,
  "status" | "retryAt" | "startedAt" | "completedAt" | "lastError"
>;
type ParentSchedule = {
  status: string;
  retryAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
};
type ProviderState = {
  version: 1;
  provider: PlaylistProvider;
  jobId: string;
  status: "PENDING" | "RUNNING" | "FAILED" | "BLOCKED" | "SUCCEEDED";
  attempts: number;
  retryAt: string | null;
  diagnostic?: string;
  parent?: ParentSchedule;
  leaseOwner?: string;
  completedAt?: string;
};
const stateKey = (provider: PlaylistProvider, id: string) =>
  `playlist-provider:v1:${provider}:${id}`;
export function providerRetryDelay(attempt: number, error: unknown) {
  const failure = error as { code?: unknown; stderr?: unknown };
  if (isSavedProgress(error)) return 60_000;
  const lines = typeof failure?.stderr === "string" ? failure.stderr.split("\n") : [];
  if (
    (failure?.code === 2 && lines.includes("youtube_quota_bound_reached")) ||
    (failure?.code === 3 &&
      lines.some((l) =>
        [
          "youtube_insert_readback_failed",
          "youtube_metadata_readback_failed",
          "youtube_delete_readback_failed",
        ].includes(l),
      ))
  )
    return 60_000;
  return Math.min(86_400_000, 60_000 * 2 ** Math.min(attempt - 1, 11));
}
function schedule(row: Schedule): ParentSchedule {
  return {
    status: row.status,
    retryAt: row.retryAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    lastError: row.lastError,
  };
}
function restore(before: ParentSchedule) {
  return {
    ...before,
    status: before.status as "PENDING" | "FAILED" | "SUCCEEDED",
    retryAt: before.retryAt ? new Date(before.retryAt) : null,
    startedAt: before.startedAt ? new Date(before.startedAt) : null,
    completedAt: before.completedAt ? new Date(before.completedAt) : null,
    leaseOwner: null,
    leaseExpiresAt: null,
  };
}
/** A dead worker leaves its job RUNNING. Restore every job of the festival whose lease has expired
 * from the before-image of the provider that held it: an older job is never a candidate again,
 * but would hold back all newer ones. The caller owns the festival lock.
 */
async function recoverExpiredLeases(tx: DatabaseReader, festivalSlug: string, now: Date) {
  const { CatalogPlaylistRefresh, OperationalState } = tx.orm.public;
  const expired = await CatalogPlaylistRefresh.where({ festivalSlug, status: "RUNNING" })
    .where((job) => job.leaseExpiresAt.lte(now))
    .select("id", "leaseOwner")
    .all();
  for (const job of expired)
    for (const provider of playlistProviders) {
      const record = OperationalState.where({ key: stateKey(provider, job.id) });
      const state = (await record.first())?.payload as ProviderState | undefined;
      if (state?.status !== "RUNNING" || !state.parent || state.leaseOwner !== job.leaseOwner)
        continue;
      const failed: ProviderState = {
        ...state,
        status: "FAILED",
        retryAt: now.toISOString(),
        diagnostic: "provider_lease_expired",
      };
      await record.updateAll({ payload: failed });
      await CatalogPlaylistRefresh.where({ id: job.id }).updateAll(restore(state.parent));
    }
}
async function claimProvider(database: Database, provider: PlaylistProvider) {
  // Select newest requested-provider publication BEFORE checking eligibility. Old generations must
  // never overwrite a newer one just because its other provider is blocked.
  // Do not limit this list (at most one row per current edition): most reasons to skip a job are
  // checked under the festival lock below, so a limit would let such jobs hide a newer one.
  if (await isProviderPaused(database, provider)) return null;
  const due = database.raw.sql`
    SELECT latest.id, latest."festivalSlug" FROM (
      SELECT DISTINCT ON (j."festivalSlug", p."editionYear") j.id, j."festivalSlug", j.status, j."requestedAt"
      FROM "CatalogPlaylistRefresh" j JOIN "CatalogPublication" p ON p.id = j."publicationId"
      JOIN "Festival" f ON f.slug = j."festivalSlug"
      JOIN "FestivalEdition" e ON e."festivalId" = f.id AND e.year = p."editionYear" AND e."recordState" = 'CURRENT'
      WHERE p."lineupChanged" = true AND (
        p.evidence IS NULL OR NOT (p.evidence ? 'providers')
        OR (jsonb_typeof(p.evidence->'providers') = 'array' AND (p.evidence->'providers') ? ${provider}::text)
      )
      ORDER BY j."festivalSlug", p."editionYear", p."createdAt" DESC, j.id DESC
    ) latest
    WHERE latest.status <> 'SUCCEEDED' AND NOT EXISTS (
      SELECT 1 FROM "OperationalState" held
      WHERE held.key = 'playlist-provider:v1:' || ${provider}::text || ':' || latest.id
        AND held.payload->>'status' = 'BLOCKED'
    )
    ORDER BY latest."requestedAt"`;
  const candidates = await database.query(
    due.returnsRow({ id: "pg/text@1", festivalSlug: "pg/text@1" }).build(),
  );
  for (const candidate of candidates) {
    const result = await database.transaction(async (tx) => {
      const { CatalogPlaylistRefresh, OperationalState } = tx.orm.public;
      await lockFestivalPlaylists(tx, candidate.festivalSlug);
      const row = CatalogPlaylistRefresh.where({ id: candidate.id });
      await row.select("id").forUpdate().first();
      const now = await databaseTime(tx);
      await recoverExpiredLeases(tx, candidate.festivalSlug, now);
      const { publication, ...job } = await row
        .include("publication", (stored) => stored.select("evidence"))
        .firstOrThrow();
      const providers = requestedProviders(publication!.evidence);
      if (!providers.includes(provider)) return null;
      const key = stateKey(provider, job.id);
      const record = await OperationalState.where({ key }).first();
      let state = record?.payload as ProviderState | undefined;
      if (
        state &&
        (state.version !== 1 ||
          state.provider !== provider ||
          state.jobId !== job.id ||
          !Number.isSafeInteger(state.attempts) ||
          state.attempts < 0)
      )
        throw Error("Invalid provider state");
      if (job.status === "SUCCEEDED" || job.status === "RUNNING" || job.leaseOwner) return null;
      // A existing FAILED/null retry is a hold, NOT permission to resume a cancelled
      // or ambiguous task. Never infer cancellation from text or clear that hold.
      if (job.status === "FAILED" && !job.retryAt) return null;
      if (
        await CatalogPlaylistRefresh.where({ festivalSlug: job.festivalSlug, status: "RUNNING" })
          .where((other) => other.id.neq(job.id))
          .select("id")
          .first()
      )
        return null;
      if (!state)
        state = {
          version: 1,
          provider,
          jobId: job.id,
          status: "PENDING",
          attempts: 0,
          retryAt: provider === "youtube_music" ? (job.retryAt?.toISOString() ?? null) : null,
        };
      if (
        state.status === "BLOCKED" ||
        state.status === "SUCCEEDED" ||
        (state.retryAt && new Date(state.retryAt) > now)
      )
        return null;
      // Waiting for the Spotify song report is not an attempt. Once a newer Spotify plan exists,
      // this report can no longer arrive: claim the job so that its failure stays visible.
      if (
        provider === "youtube_music" &&
        job.desiredPlan === null &&
        providers.includes("spotify") &&
        !(await isSpotifyPlanSuperseded(tx, job))
      )
        return null;
      const owner = randomUUID(),
        before = schedule(job);
      const running: ProviderState = {
        ...state,
        status: "RUNNING",
        attempts: state.attempts + 1,
        parent: before,
        leaseOwner: owner,
      };
      await OperationalState.upsert({
        create: { key, payload: running },
        update: { payload: running },
        conflictOn: ["key"],
      });
      const lease = {
        attempts: job.attempts + 1,
        leaseOwner: owner,
        leaseExpiresAt: new Date(now.getTime() + 120_000),
      };
      await row.updateAll({ ...lease, status: "RUNNING", startedAt: now });
      const { id, publicationId, festivalSlug } = job;
      const claim: PlaylistLease = { id, publicationId, festivalSlug, ...lease };
      return { claim, state: running, key, providers };
    });
    if (result) return result;
  }
  return null;
}
export async function runProviderWorker(
  database: Database,
  provider: PlaylistProvider,
  execute: (claim: PlaylistLease, guard: () => Promise<void>, signal: AbortSignal) => Promise<void>,
  stage: () => PlaylistStage = () => "setup",
) {
  await prunePlaylistDiscovery(database, provider);
  const selected = await claimProvider(database, provider);
  if (!selected) return { status: "IDLE", provider };
  const { claim, state, key, providers } = selected,
    abort = new AbortController();
  let lost: unknown;
  let renewal = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(async () => {
      try {
        await renewPlaylistRefreshLease(database, claim, 120_000);
      } catch (e) {
        lost = e;
        abort.abort();
      }
    });
  }, 30_000);
  const guard = async () => {
    if (lost) throw lost;
    await assertPlaylistRefreshLease(database, claim);
  };
  let error: unknown;
  try {
    await guard();
    await execute(claim, guard, abort.signal);
    await guard();
  } catch (e) {
    error = e;
    abort.abort();
  } finally {
    clearInterval(timer);
    await renewal;
  }
  const { retryAfterSeconds } = (error ?? {}) as { retryAfterSeconds?: number };
  if (retryAfterSeconds) await pauseProvider(database, provider, retryAfterSeconds * 1000);
  await database.transaction(async (tx) => {
    const { CatalogPlaylistRefresh, OperationalState } = tx.orm.public;
    await lockFestivalPlaylists(tx, claim.festivalSlug);
    const held = tx.raw.sql`
      SELECT id FROM "CatalogPlaylistRefresh"
      WHERE id = ${claim.id} AND status = 'RUNNING' AND "leaseOwner" = ${claim.leaseOwner}
        AND attempts = ${claim.attempts}::int
        AND "leaseExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC') FOR UPDATE`;
    const rows = await tx.query(held.returnsRow({ id: "pg/text@1" }).build());
    if (rows.length !== 1) throw Error("Provider lease lost; durable recovery required");
    const now = await databaseTime(tx);
    let retryAt = error
      ? new Date(now.getTime() + providerRetryDelay(state.attempts, error)).toISOString()
      : null;
    const lines =
      typeof (error as { stderr?: unknown })?.stderr === "string"
        ? (error as { stderr: string }).stderr.split("\n")
        : [];
    if (
      provider === "youtube_music" &&
      lines.some((line) =>
        ["youtube_provider_quota_exceeded", "youtube_provider_rejected_403_quotaExceeded"].includes(
          line,
        ),
      )
    )
      retryAt = await pauseUntilQuotaReset(tx, claim.id);
    // Only explicit identity/write ambiguity needs a permanent hold. Generic
    // reconciliation errors also cover transient read-only pagination anomalies.
    const blocked =
      provider === "youtube_music" &&
      (error as { code?: unknown })?.code === 3 &&
      lines.includes("youtube_reconciliation_required") &&
      lines.some((line) => youtubeHoldReasons.includes(line));
    if (blocked) retryAt = null;
    // Claim counters fence invocations; saved progress is not a failure.
    const attempts = state.attempts - (isSavedProgress(error) ? 1 : 0);
    const done: ProviderState = {
      version: 1,
      provider,
      jobId: claim.id,
      status: blocked ? "BLOCKED" : error ? "FAILED" : "SUCCEEDED",
      attempts,
      retryAt,
      ...(error
        ? { diagnostic: playlistFailure(stage(), error) }
        : { completedAt: now.toISOString() }),
    };
    await OperationalState.where({ key }).updateAll({ payload: done });
    const states = await readStates(
      tx,
      providers.map((wanted) => stateKey(wanted, claim.id)),
    );
    const finished = states.filter(
      ({ payload }) => (payload as ProviderState).status === "SUCCEEDED",
    );
    await CatalogPlaylistRefresh.where({ id: claim.id }).updateAll(
      finished.length === providers.length
        ? {
            status: "SUCCEEDED",
            retryAt: null,
            completedAt: now,
            leaseOwner: null,
            leaseExpiresAt: null,
            lastError: null,
          }
        : restore(state.parent!),
    );
  });
  if (!error) return { status: "SUCCEEDED", provider, jobId: claim.id };
  const diagnostic = playlistFailure(stage(), error);
  // Saved search progress or a newer plan ends a run too, but only a failure may fail the service.
  const status = isPlaylistRefreshFailure(diagnostic) ? "FAILED" : "UNFINISHED";
  return { status, provider, jobId: claim.id, diagnostic };
}

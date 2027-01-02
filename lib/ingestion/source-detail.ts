import { param } from "@prisma/orm-postgres/runtime";
import { z } from "zod";
import { readSnapshot, timestamp, type Database, type DatabaseReader } from "../database.ts";
import { isClaimable } from "./due-health.ts";
import { claimRefusedAction } from "./lease.ts";
import { archiveFailureAction } from "./recipes/archive-watch-attempts.ts";
import { loadStoredRecipeDraft, RecipeNotApplicableError } from "./recipes/drafts.ts";
import { collectionFailureAction } from "./recipes/due-worker.ts";
import { programDocumentRoutes, ticketDocumentRoutes } from "./recipes/program-captures.ts";
import { nativeProgramFailureAction } from "./recipes/program-repair-event.ts";
import { recipeSelectionAction } from "./recipes/program-selection.ts";
import type { RecipeBinding } from "./recipes/schema.ts";
import { readRecipeSourceAuthority, recipeSourceAuthorityKey } from "./recipes/source-authority.ts";
import { outcomeOf } from "./source-metrics.ts";
import { nextSourceAction, sourceState } from "./source-state.ts";

/** The page lists this many checks and selections. */
const LISTED = 20;

/** The enabled sources whose last check was put off by the website or by full storage for page copies. */
async function readPaused(reader: DatabaseReader, now: Date, sourceId?: string) {
  const deferred = reader.raw.sql`
    SELECT source.id FROM "FestivalSource" source
    CROSS JOIN LATERAL (
      SELECT pin.id FROM "RecipeAttemptPin" pin
      WHERE pin."sourceId" = source.id AND pin.id IS DISTINCT FROM source."leaseRecipeAttemptId"
      ORDER BY pin."claimedAt" DESC, pin.id DESC
      LIMIT 1
    ) latest
    JOIN "RecipeAttemptCost" cost ON cost."attemptPinId" = latest.id
    WHERE source.enabled AND source.id = coalesce(${param(sourceId ?? null, { codecId: "pg/text@1" })}, source.id)
      AND source."nextRunAt" > ${timestamp(reader, now)}
      AND cost.outcome = 'deferred' AND cost.reason IN ('originPaused', 'captureQuota')
  `;
  const rows = await reader.query(deferred.returnsRow({ id: "pg/text@1" }).build());
  return new Set(rows.map(({ id }) => id));
}

/** The enabled sources with their state, for the list in Parser diagnostics. */
export async function listSourceHealth(database: Database) {
  const { FestivalSource } = database.orm.public;
  const [sources, claimable, paused] = await Promise.all([
    FestivalSource.where({ enabled: true })
      .orderBy([(source) => source.festivalSlug.asc(), (source) => source.url.asc()])
      .select(
        "id",
        "festivalSlug",
        "editionYear",
        "url",
        "consecutiveFailures",
        "failureStartedAt",
        "deprecatedAt",
        "lastError",
        "lastAttemptAt",
        "nextRunAt",
      )
      .limit(1000)
      .all(),
    FestivalSource.where(isClaimable).select("id").all(),
    readPaused(database, new Date()),
  ]);
  const checked = new Set(claimable.map(({ id }) => id));
  return sources.map((source) => ({
    ...source,
    state: sourceState({
      ...source,
      enabled: true,
      claimable: checked.has(source.id),
      paused: paused.has(source.id),
    }),
  }));
}
export type SourceHealth = Awaited<ReturnType<typeof listSourceHealth>>[number];

type StoredPair = Awaited<ReturnType<typeof loadStoredRecipeDraft>>;
type LinkedDocument =
  | NonNullable<RecipeBinding["linkedHtml"]>["children"][number]
  | NonNullable<RecipeBinding["linkedHtmlChain"]>["second"];

/** A discovered document has no fixed path, only the rule that its address must match. */
function linkedAddress(document: LinkedDocument) {
  if ("targetPath" in document) return document.targetPath;
  if ("pathPrefixes" in document) return document.pathPrefixes.map((path) => `${path}…`).join(" ");
  return "pathPrefix" in document ? `${document.pathPrefix}…` : document.followLinkPattern;
}

/**
 * The documents that a stored pair may request. A failing step names one of these roles, but a page
 * sequence, listed here as `pages`, names the position of the failing page, such as `page-2`.
 */
function documentRoles({ binding }: StoredPair) {
  const { origin, linkedHtml, linkedHtmlChain: chain, pageSequence } = binding;
  const entry = { role: "entry", address: binding.entryFetchPath ?? binding.entryPath };
  const local = (url: string) => (url.startsWith(`${origin}/`) ? url.slice(origin.length) : url);
  if (pageSequence)
    return [
      entry,
      ...pageSequence.routes.map((route) => ({
        role: "pages",
        address: "path" in route ? route.path : "url" in route ? route.url : `${route.prefix}…`,
      })),
    ];
  const linked = chain ? [chain.first, chain.second] : linkedHtml?.children;
  if (linked)
    return [entry, ...linked.map((item) => ({ role: item.role, address: linkedAddress(item) }))];
  const routes = ticketDocumentRoutes(binding) ?? programDocumentRoutes(binding);
  return [entry, ...routes.slice(1).map((r) => ({ role: r.stepId, address: local(r.url) }))];
}

const readSource = ({ orm }: DatabaseReader, id: string) =>
  orm.public.FestivalSource.where({ id })
    .include("festival", (festival) => festival.select("name"))
    .include("edition", (edition) => edition.select("recordState"))
    .include("recipeActivation", (selection) => selection.select("revision", "generation"))
    .first();
type Source = NonNullable<Awaited<ReturnType<typeof readSource>>>;

/** The selected pair without its program source. `stored` is null if the pair no longer validates. */
async function readSelectedRecipe(tx: DatabaseReader, source: Source) {
  const { revision, generation } = source.recipeActivation ?? {};
  if (revision == null || generation === undefined) return null;
  try {
    const pair = await loadStoredRecipeDraft(tx, { sourceId: source.id, revision });
    const { binding, recipe } = pair;
    const authority =
      source.editionId &&
      (await readRecipeSourceAuthority(tx, recipeSourceAuthorityKey(source, revision, pair)));
    return {
      revision,
      generation,
      stored: {
        binding: { id: binding.bindingId, revision: binding.revision },
        recipe: { id: recipe.recipeId, revision: recipe.revision },
        engine: recipe.engine,
        documents: documentRoles(pair),
        lineupPage: binding.lineupPage ?? null,
        authority: authority
          ? { fields: authority.review.fields, effects: authority.review.effects }
          : null,
      },
    };
  } catch (error) {
    if (!(error instanceof RecipeNotApplicableError)) throw error;
    return { revision, generation, stored: null };
  }
}

const orNull = <Codec extends string>(codecId: Codec) => ({ codecId, nullable: true }) as const;

type SelectionRow = {
  id: string;
  at: Date;
  before: number | null;
  after: number | null;
  generation: number;
  reason: string | null;
};
/** The approval evidence and the actor stay in the audit. */
async function readSelections(tx: DatabaseReader, sourceId: string): Promise<SelectionRow[]> {
  const selections = tx.raw.sql`
  SELECT id, "createdAt" AS at, ("beforeValue"->>'revision')::int AS before,
    ("afterValue"->>'revision')::int AS after, ("afterValue"->>'generation')::int AS generation,
    metadata->>'reason' AS reason
  FROM "AdminAuditEntry"
  WHERE "resourceKind" IS NULL AND "resourceKey" = ${sourceId} AND action = ${recipeSelectionAction}
  ORDER BY "createdAt" DESC, id DESC
  LIMIT ${LISTED}
  `;
  const plan = selections
    .returnsRow({
      id: "pg/text@1",
      at: "pg/timestamp-date@1",
      before: orNull("pg/int4@1"),
      after: orNull("pg/int4@1"),
      generation: "pg/int4@1",
      reason: orNull("pg/text@1"),
    })
    .build();
  return tx.query(plan);
}

const step = z.object({
  stepId: z.string().optional(),
  reason: z.string(),
  status: z.number().optional(),
});
type Step = z.infer<typeof step>;
/** What the audit keeps about a check without a result. The archive entry has one `failure`. */
const cause = z.object({
  attemptPinId: z.string().optional(),
  reason: z.string().optional(),
  failures: z.array(step).optional(),
  failure: step.optional(),
  error: z.object({ name: z.string(), code: z.string().optional() }).optional(),
});
type Cause = z.infer<typeof cause>;

type RunRow = {
  id: string;
  revision: number;
  at: Date;
  outcome: string | null;
  reason: string | null;
  status: string | null;
  partial: boolean;
  captureId: string | null;
  expiresAt: Date | null;
  failures: unknown;
  candidateId: string | null;
};
/** The failures of optional documents are only in the manifest. Nothing else of it leaves the database. */
async function readRuns(tx: DatabaseReader, sourceId: string): Promise<RunRow[]> {
  const runs = tx.raw.sql`
  SELECT pin.id, pin.revision, pin."claimedAt" AS at, cost.outcome, cost.reason,
    attempt.status::text, attempt.error IS NOT NULL AS partial,
    capture.id AS "captureId", capture."expiresAt",
    capture.manifest->'acquisitionFailures' AS failures, candidate.id AS "candidateId"
  FROM "RecipeAttemptPin" pin
  LEFT JOIN "RecipeAttemptCost" cost ON cost."attemptPinId" = pin.id
  LEFT JOIN "ImporterRecipeCaptureRun" capture ON capture."attemptPinId" = pin.id
  LEFT JOIN "IngestionAttempt" attempt ON attempt."recipeCaptureId" = capture.id
  LEFT JOIN "IngestionCandidate" candidate ON candidate."attemptId" = attempt.id
  WHERE pin."sourceId" = ${sourceId}
  ORDER BY pin."claimedAt" DESC, pin.id DESC
  LIMIT ${LISTED}
  `;
  const plan = runs
    .returnsRow({
      id: "pg/text@1",
      revision: "pg/int4@1",
      at: "pg/timestamp-date@1",
      outcome: orNull("pg/text@1"),
      reason: orNull("pg/text@1"),
      status: orNull("pg/text@1"),
      partial: "pg/bool@1",
      captureId: orNull("pg/text@1"),
      expiresAt: orNull("pg/timestamp-date@1"),
      failures: orNull("pg/jsonb@1"),
      candidateId: orNull("pg/text@1"),
    })
    .build();
  return tx.query(plan);
}

async function readCauses(tx: DatabaseReader, sourceId: string, since?: Date) {
  const newest = tx.orm.public.AdminAuditEntry.orderBy([
    (entry) => entry.createdAt.desc(),
    (entry) => entry.id.desc(),
  ])
    .select("id", "action", "createdAt", "metadata")
    .limit(LISTED);
  const actions = [collectionFailureAction, nativeProgramFailureAction, claimRefusedAction];
  const entries = await newest
    .where({ resourceKind: null, resourceKey: sourceId })
    .where((entry) => entry.action.in(actions))
    .all();
  // The archive entry names its source only in the metadata, so the listed checks bound the search.
  const archive = since
    ? await newest
        .where({ action: archiveFailureAction })
        .where((entry) => entry.createdAt.gte(since))
        .where(({ metadata }) =>
          tx.raw.sql`${metadata}->>'sourceId' = ${sourceId}`.returns("pg/bool@1"),
        )
        .all()
    : [];
  return [...entries, ...archive].flatMap(({ metadata, ...entry }) => {
    const parsed = cause.safeParse(metadata);
    return parsed.success ? [{ ...entry, ...parsed.data }] : [];
  });
}

/** The failing documents of one check, or its cause alone if no document failed. */
function failingSteps(found: Cause | undefined, stored: unknown, reason?: string | null) {
  const { failures, failure, error } = found ?? {};
  const listed = failures?.length ? failures : failure && [failure];
  const steps: Step[] | undefined = listed ?? z.array(step).safeParse(stored).data;
  const alone = error ? "unexpectedError" : (found?.reason ?? reason);
  const causes: Step[] = steps?.length ? steps : alone ? [{ reason: alone }] : [];
  return causes.map(({ stepId, status, reason }) => ({
    role: stepId ?? null,
    reason,
    status: status ?? null,
    error: error ? [error.name, error.code].filter(Boolean).join(" ") : null,
  }));
}

/** Claims of the importer and refused claims, newest first. */
async function readChecks(tx: DatabaseReader, sourceId: string, runningId?: string) {
  const runs = await readRuns(tx, sourceId);
  const causes = await readCauses(tx, sourceId, runs.at(-1)?.at);
  const byRun = new Map(causes.map((entry) => [entry.attemptPinId, entry]));
  const checks = runs.map((run) => {
    const { id, at, revision, outcome, reason, status, partial, candidateId } = run;
    const found = byRun.get(id);
    const failed = found && { status: "FAILED", partial: false };
    const attempt = status ? { status, partial } : (failed ?? null);
    return {
      id,
      at,
      revision,
      outcome:
        id === runningId ? "running" : outcomeOf({ cost: outcome ? { outcome } : null, attempt }),
      steps: failingSteps(found, run.failures, reason),
      capture: run.captureId && run.expiresAt && { id: run.captureId, expiresAt: run.expiresAt },
      candidateId,
    };
  });
  const refused = causes
    .filter(({ action }) => action === claimRefusedAction)
    .map((entry) => ({
      id: entry.id,
      at: entry.createdAt,
      revision: null,
      outcome: "claimRefused",
      steps: failingSteps(entry, null),
      capture: null,
      candidateId: null,
    }));
  return [...checks, ...refused]
    .toSorted((a, b) => b.at.getTime() - a.at.getTime())
    .slice(0, LISTED);
}

/** One consistent, read-only view of a source for the admin console. Null if no source has this ID. */
export function readSourceDetail(database: Database, id: string, now = new Date()) {
  return readSnapshot(
    database,
    async (tx) => {
      await tx.execute(tx.raw.sql`SET LOCAL statement_timeout = '5s'`.affectedCount().build());
      const source = await readSource(tx, id);
      if (!source) return null;
      const claimable = await tx.orm.public.FestivalSource.where({ id })
        .where(isClaimable)
        .select("id")
        .first();
      const running = source.leaseExpiresAt && source.leaseExpiresAt > now;
      const runningId = (running && source.leaseRecipeAttemptId) || undefined;
      const checks = await readChecks(tx, id, runningId);
      const selections = await readSelections(tx, id);
      const recipe = await readSelectedRecipe(tx, source);

      const paused = (await readPaused(tx, now, id)).size > 0;
      const state = sourceState({ ...source, claimable: claimable !== null, paused });
      const selection = recipe && selections.find((s) => s.generation === recipe.generation);
      const failed = checks.find(({ outcome, steps }) => outcome !== "deferred" && steps.length);
      const { lastError, lastAttemptAt, deprecatedAt, fetchUrl } = source;
      const failure = failed?.steps[0] ?? (lastError ? { reason: lastError, status: null } : null);
      // A failure from before the selection says nothing about the recipe that the next check uses.
      const failedAt = failed?.at ?? lastAttemptAt;
      const outdated = selection && failedAt && failedAt < selection.at;
      // The rule of moveRecipeSource.
      const movable = !deprecatedAt && !fetchUrl;
      return {
        id,
        festival: source.festival?.name ?? source.festivalSlug,
        festivalSlug: source.festivalSlug,
        editionYear: source.editionYear,
        editionState: source.edition?.recordState ?? null,
        url: source.url,
        state,
        action: nextSourceAction(state, outdated ? null : failure, movable),
        consecutiveFailures: source.consecutiveFailures,
        failureStartedAt: source.failureStartedAt,
        lastSuccessAt: source.lastSuccessAt,
        nextRunAt: source.nextRunAt,
        recipe,
        selections: selections.map(({ generation: _generation, ...selection }) => selection),
        // What the active generation replaced directly, as its receipt records.
        rollbackRevision: selection?.before ?? null,
        checks,
      };
    },
    30_000,
  );
}
export type SourceDetail = NonNullable<Awaited<ReturnType<typeof readSourceDetail>>>;

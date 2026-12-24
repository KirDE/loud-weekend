import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { claimableSource } from "./due-health.ts";
import { claimRefusedAction } from "./lease.ts";
import { archiveFailureAction } from "./recipes/archive-watch-attempts.ts";
import { loadStoredRecipeDraft, RecipeNotApplicableError } from "./recipes/drafts.ts";
import { collectionFailureAction } from "./recipes/due-worker.ts";
import { programDocumentRoutes, ticketDocumentRoutes } from "./recipes/program-captures.ts";
import { nativeProgramFailureAction } from "./recipes/program-repair-event.ts";
import { recipeSelectionAction } from "./recipes/program-selection.ts";
import { recipeStepPath, type RecipeBinding } from "./recipes/schema.ts";
import { readRecipeSourceAuthority, recipeSourceAuthorityKey } from "./recipes/source-authority.ts";
import { outcomeOf } from "./source-metrics.ts";
import { nextSourceAction, sourceState } from "./source-state.ts";

/** The page lists this many checks and selections. */
const LISTED = 20;

/** The enabled sources whose last check was put off by the website or by full storage for page copies. */
async function readPaused(db: Prisma.TransactionClient, now: Date, sourceId?: string) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT source.id FROM "FestivalSource" source
    CROSS JOIN LATERAL (
      SELECT pin.id FROM "RecipeAttemptPin" pin
      WHERE pin."sourceId" = source.id AND pin.id IS DISTINCT FROM source."leaseRecipeAttemptId"
      ORDER BY pin."claimedAt" DESC, pin.id DESC
      LIMIT 1
    ) latest
    JOIN "RecipeAttemptCost" cost ON cost."attemptPinId" = latest.id
    WHERE source.enabled ${sourceId ? Prisma.sql`AND source.id = ${sourceId}` : Prisma.empty}
      AND source."nextRunAt" > (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')
      AND cost.outcome = 'deferred' AND cost.reason IN ('originPaused', 'captureQuota')
  `;
  return new Set(rows.map(({ id }) => id));
}

/** The enabled sources with their state, for the list in Parser diagnostics. */
export async function listSourceHealth(db: PrismaClient) {
  const [sources, claimable, paused] = await Promise.all([
    db.festivalSource.findMany({
      where: { enabled: true },
      select: {
        id: true,
        festivalSlug: true,
        editionYear: true,
        url: true,
        consecutiveFailures: true,
        failureStartedAt: true,
        deprecatedAt: true,
        lastError: true,
        lastAttemptAt: true,
        nextRunAt: true,
      },
      orderBy: [{ festivalSlug: "asc" }, { url: "asc" }],
      take: 1000,
    }),
    db.festivalSource.findMany({ where: claimableSource, select: { id: true } }),
    readPaused(db, new Date()),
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
function documentRoles({ kind, binding, recipe }: StoredPair) {
  const { origin, linkedHtml, linkedHtmlChain: chain, pageSequence } = binding;
  const entry = { role: "entry", address: binding.entryFetchPath ?? binding.entryPath };
  const local = (url: string) => (url.startsWith(`${origin}/`) ? url.slice(origin.length) : url);
  if (kind === "declarative")
    return recipe.steps.map((step) => ({
      role: step.id,
      address: step.access.kind === "entry" ? entry.address : recipeStepPath(binding, step),
    }));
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

const sourceSelect = {
  id: true,
  festivalId: true,
  festivalSlug: true,
  editionId: true,
  editionYear: true,
  url: true,
  parserKey: true,
  strategies: true,
  fetchUrl: true,
  followLinkPattern: true,
  requestHeaders: true,
  enabled: true,
  consecutiveFailures: true,
  failureStartedAt: true,
  deprecatedAt: true,
  lastError: true,
  lastAttemptAt: true,
  lastSuccessAt: true,
  nextRunAt: true,
  leaseExpiresAt: true,
  leaseRecipeAttemptId: true,
  festival: { select: { name: true } },
  edition: { select: { recordState: true } },
  recipeActivation: { select: { revision: true, generation: true } },
} satisfies Prisma.FestivalSourceSelect;
type Source = Prisma.FestivalSourceGetPayload<{ select: typeof sourceSelect }>;

/** The selected pair without its program source. `stored` is null if the pair no longer validates. */
async function readSelectedRecipe(tx: Prisma.TransactionClient, source: Source) {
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
        engine: pair.kind === "program" ? pair.recipe.engine : null,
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

type SelectionRow = {
  id: string;
  at: Date;
  before: number | null;
  after: number | null;
  generation: number;
  reason: string | null;
};
/** The approval evidence and the actor stay in the audit. */
const readSelections = (tx: Prisma.TransactionClient, sourceId: string) => tx.$queryRaw<
  SelectionRow[]
>`
  SELECT id, "createdAt" AS at, "beforeValue"->'revision' AS before, "afterValue"->'revision' AS after,
    "afterValue"->'generation' AS generation, metadata->>'reason' AS reason
  FROM "AdminAuditEntry"
  WHERE "resourceKind" IS NULL AND "resourceKey" = ${sourceId} AND action = ${recipeSelectionAction}
  ORDER BY "createdAt" DESC, id DESC
  LIMIT ${LISTED}
`;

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
const readRuns = (tx: Prisma.TransactionClient, sourceId: string) => tx.$queryRaw<RunRow[]>`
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

async function readCauses(tx: Prisma.TransactionClient, sourceId: string, since?: Date) {
  const query = {
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LISTED,
    select: { id: true, action: true, createdAt: true, metadata: true },
  } satisfies Prisma.AdminAuditEntryFindManyArgs;
  const action = { in: [collectionFailureAction, nativeProgramFailureAction, claimRefusedAction] };
  const entries = await tx.adminAuditEntry.findMany({
    ...query,
    where: { resourceKind: null, resourceKey: sourceId, action },
  });
  // The archive entry names its source only in the metadata, so the listed checks bound the search.
  const archive = since
    ? await tx.adminAuditEntry.findMany({
        ...query,
        where: {
          action: archiveFailureAction,
          createdAt: { gte: since },
          metadata: { path: ["sourceId"], equals: sourceId },
        },
      })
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
async function readChecks(tx: Prisma.TransactionClient, sourceId: string, runningId?: string) {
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
export function readSourceDetail(db: PrismaClient, id: string, now = new Date()) {
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
      const source = await tx.festivalSource.findUnique({ where: { id }, select: sourceSelect });
      if (!source) return null;
      const claimable = await tx.festivalSource.count({ where: { id, ...claimableSource } });
      const running = source.leaseExpiresAt && source.leaseExpiresAt > now;
      const runningId = (running && source.leaseRecipeAttemptId) || undefined;
      const checks = await readChecks(tx, id, runningId);
      const selections = await readSelections(tx, id);
      const recipe = await readSelectedRecipe(tx, source);

      const paused = (await readPaused(tx, now, id)).size > 0;
      const state = sourceState({ ...source, claimable: claimable > 0, paused });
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
        // The rule of recipeEngineCounts: what the active generation replaced directly.
        rollbackRevision: selection?.before ?? null,
        checks,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 },
  );
}
export type SourceDetail = NonNullable<Awaited<ReturnType<typeof readSourceDetail>>>;

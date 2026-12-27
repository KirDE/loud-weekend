import { maintenanceItems, type MaintenanceEvent } from "./source-maintenance-items.ts";

/** Below this number of values the report states no median, 90th percentile or rate. */
export const MIN_SAMPLE = 10;

/** Fields that one statement of a page proves together. A ticket link never proves ticket stock. */
export const fieldGroups = {
  dates: ["startDate", "endDate"],
  lineup: ["lineup", "headliners"],
  ticketStatus: ["ticketStatus", "ordinaryAdmission"],
  ticketLink: ["ticketsUrl", "ordinaryAdmission"],
  place: ["city", "venue"],
  status: ["status"],
  organizer: ["organizer"],
  camping: ["camping"],
  arrival: ["arrival"],
  overview: ["overview"],
  saleStart: ["saleStart"],
  ticketCategories: ["ticketCategories"],
};
const groupNames = Object.keys(fieldGroups) as (keyof typeof fieldGroups)[];
const groupsOf = (fields: readonly string[]) =>
  groupNames.filter((group) => fieldGroups[group].some((field) => fields.includes(field)));

/** Causes that are a limit of the importer and not an answer of the page. */
const limitReasons = new Set([
  "originBusy",
  "originPaused",
  "captureQuota",
  "deadline",
  "bodyTooLarge",
  "resourceLimit",
  "outputTooLarge",
  "unprocessablePage",
]);
const unsettled = new Set(["failed", "partialReview", "deferred", "error"]);

export type MetricSource = {
  id: string;
  festivalSlug: string;
  editionId: string | null;
  enabled: boolean;
  retired: boolean;
  /** The importer can claim it. */
  claimable: boolean;
  revision: number | null;
  consecutiveFailures: number;
  failureStartedAt: Date | null;
  deprecatedAt: Date | null;
};
/** One live claim with what the worker stored for it. Replays and shadow runs have no claim. */
export type MetricRun = {
  sourceId: string;
  revision: number;
  claimedAt: Date;
  /** The run read the present page and edition of its source. */
  current: boolean;
  cost: {
    finishedAt: Date;
    outcome: string;
    reason: string | null;
    requests: number;
    responseBytes: number;
  } | null;
  attempt: { status: string; partial: boolean; endedAt: Date; durationMs: number } | null;
  /** Fields with accepted evidence for exactly the edition of the recipe. */
  verifiedFields: string[];
  review: {
    state: string;
    reviewedAt: Date | null;
    captureExpiresAt: Date;
    conflicting: boolean;
  } | null;
};
/** Stored revisions with the reviewed field scope, if somebody recorded one. */
export type MetricRevision = {
  sourceId: string;
  revision: number;
  pattern: string;
  fields: string[] | null;
};
export type MetricInput = {
  now: Date;
  from: Date;
  to: Date;
  complete: boolean;
  sources: MetricSource[];
  runs: MetricRun[];
  revisions: MetricRevision[];
  maintenance: MaintenanceEvent[];
};

const hoursBetween = (from: Date, to: Date) =>
  Math.round((to.getTime() - from.getTime()) / 360_000) / 10;
const revisionKey = (item: { sourceId: string; revision: number | null }) =>
  `${item.sourceId}:${item.revision}`;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const latest = (dates: Date[]) =>
  dates.reduce<Date | null>((last, date) => (last && last >= date ? last : date), null);

function countBy(values: (string | null)[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value ?? "unknown"] = (counts[value ?? "unknown"] ?? 0) + 1;
  return counts;
}

const sampleOf = (count: number) => (!count ? "empty" : count < MIN_SAMPLE ? "low" : "sufficient");

export function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const { length: count } = sorted;
  const rank = (share: number) =>
    count < MIN_SAMPLE ? null : sorted[Math.ceil(share * count) - 1];
  return {
    count,
    sample: sampleOf(count),
    median: rank(0.5),
    p90: rank(0.9),
    max: sorted.at(-1) ?? null,
  };
}

function sourceKind({ enabled, retired, claimable }: MetricSource) {
  if (retired) return "retired";
  if (!enabled) return "disabled";
  return claimable ? "automated" : "manual";
}

/** Runs from before the cost records keep the outcome that their stored attempt proves. */
export function outcomeOf({
  cost,
  attempt,
}: {
  cost: { outcome: string } | null;
  attempt: { status: string; partial: boolean } | null;
}) {
  if (cost) return cost.outcome;
  switch (attempt?.status) {
    case "UNCHANGED":
      return "unchanged";
    case "PUBLISHABLE":
      return "published";
    case "REVIEW":
      return attempt.partial ? "partialReview" : "reviewPending";
    case "FAILED":
      return "failed";
    default:
      return "unrecorded";
  }
}

const durationOf = ({ attempt, cost, claimedAt }: MetricRun) =>
  attempt?.durationMs ?? (cost ? cost.finishedAt.getTime() - claimedAt.getTime() : null);

/** A later run of a source whose previous run failed or was deferred. */
function retriesIn(runs: MetricRun[]) {
  const previous = new Map<string, MetricRun>();
  const retries = new Set<MetricRun>();
  for (const run of runs) {
    const before = previous.get(run.sourceId);
    if (before && unsettled.has(outcomeOf(before))) retries.add(run);
    previous.set(run.sourceId, run);
  }
  return retries;
}

function costOf(runs: MetricRun[]) {
  const costs = runs.flatMap(({ cost }) => (cost ? [cost] : []));
  return {
    runs: runs.length,
    recorded: costs.length,
    requests: costs.length ? sum(costs.map(({ requests }) => requests)) : null,
    responseBytes: costs.length ? sum(costs.map(({ responseBytes }) => responseBytes)) : null,
  };
}

function summarizeRevision(runs: MetricRun[], retries: Set<MetricRun>) {
  const reasons = runs.flatMap((run) => (run.cost?.reason ? [run.cost.reason] : []));
  const durations = runs.map(durationOf).filter((value) => value !== null);
  return {
    outcomes: countBy(runs.map(outcomeOf)),
    verified: runs.filter(({ verifiedFields }) => verifiedFields.length).length,
    reasons: countBy(reasons),
    limitReached: reasons.filter((reason) => limitReasons.has(reason)).length,
    cost: costOf(runs),
    retries: costOf(runs.filter((run) => retries.has(run))),
    durationMs: distribution(durations),
  };
}

function summarizeCoverage(input: MetricInput, automated: MetricSource[]) {
  const scopes = new Map(input.revisions.map((item) => [revisionKey(item), item.fields]));
  const scopeOf = ({ id, revision }: MetricSource) =>
    scopes.get(revisionKey({ sourceId: id, revision })) ?? null;
  const verifiedAt = new Map<string, Date>();
  for (const { current, sourceId, attempt, verifiedFields } of input.runs) {
    if (!current || !attempt) continue;
    for (const group of groupsOf(verifiedFields)) {
      const key = `${sourceId}:${group}`;
      const known = verifiedAt.get(key);
      if (!known || known < attempt.endedAt) verifiedAt.set(key, attempt.endedAt);
    }
  }
  return {
    unknownScope: automated.filter((source) => !scopeOf(source)).length,
    fieldGroups: groupNames.map((group) => {
      const sources = automated.filter((source) => groupsOf(scopeOf(source) ?? []).includes(group));
      const lastVerified = Object.fromEntries(
        sources.map(({ id }) => [id, verifiedAt.get(`${id}:${group}`) ?? null]),
      );
      const dates = Object.values(lastVerified).filter((date) => date !== null);
      return {
        group,
        sources: sources.length,
        editions: new Set(sources.map(({ editionId }) => editionId)).size,
        neverVerified: sources.length - dates.length,
        ageHours: distribution(dates.map((date) => hoursBetween(date, input.now))),
        lastVerified,
      };
    }),
  };
}

function summarizeReviews({ runs, from, to, now }: MetricInput) {
  // A newer claim of the source, like an expired capture, blocks every decision about a result.
  const lastClaim = new Map(runs.map(({ sourceId, claimedAt }) => [sourceId, claimedAt]));
  const reviews = runs.flatMap(({ review, attempt, sourceId, claimedAt }) => {
    if (!review || attempt?.status !== "REVIEW") return [];
    const stale = review.captureExpiresAt <= now || claimedAt < lastClaim.get(sourceId)!;
    return [{ ...review, endedAt: attempt.endedAt, stale }];
  });
  const decided = reviews.filter(
    ({ reviewedAt }) => reviewedAt && reviewedAt >= from && reviewedAt < to,
  );
  const count = (...states: string[]) =>
    decided.filter(({ state }) => states.includes(state)).length;
  const accepted = count("APPROVED", "PUBLISHED");
  const rejected = count("REJECTED");
  const sample = sampleOf(accepted + rejected);
  const pending = reviews.filter(({ state }) => state === "PENDING");
  return {
    window: {
      opened: reviews.filter(({ endedAt }) => endedAt >= from && endedAt < to).length,
      accepted,
      rejected,
      superseded: count("SUPERSEDED"),
      sample,
      acceptanceRate: sample === "sufficient" ? accepted / (accepted + rejected) : null,
    },
    current: {
      pending: pending.length,
      stale: pending.filter(({ stale }) => stale).length,
      ageHours: distribution(pending.map(({ endedAt }) => hoursBetween(endedAt, now))),
    },
  };
}

/** Sources rejected for conflicting evidence that no later run could verify. */
function unresolvedConflicts(runs: MetricRun[], automated: MetricSource[]) {
  return automated.filter(({ id }) => {
    const own = runs.filter(({ sourceId }) => sourceId === id);
    const conflict = latest(
      own.flatMap(({ review }) => (review?.conflicting ? (review.reviewedAt ?? []) : [])),
    );
    return (
      conflict && !own.some((run) => run.verifiedFields.length > 0 && run.claimedAt > conflict)
    );
  }).length;
}

function summarizeMaintenance(input: MetricInput) {
  const revisions = new Map(input.revisions.map((item) => [revisionKey(item), item]));
  // A recipe with an empty reviewed scope only watches the page for a new edition.
  const settled = input.runs.flatMap((run): MaintenanceEvent[] => {
    const { sourceId, revision, claimedAt, attempt, review, verifiedFields } = run;
    const watches = revisions.get(revisionKey(run))?.fields?.length === 0;
    if (!attempt || attempt.partial) return [];
    if (!verifiedFields.length && !(watches && outcomeOf(run) === "unchanged")) return [];
    const at = review?.reviewedAt ?? attempt.endedAt;
    return [{ type: "verified", sourceId, revision, claimedAt, at }];
  });
  const active = new Set(
    input.sources.flatMap(({ id, enabled, retired }) => (enabled && !retired ? [id] : [])),
  );
  const items = maintenanceItems([...input.maintenance, ...settled])
    .filter(({ sourceId, endedAt }) =>
      endedAt ? endedAt >= input.from && endedAt < input.to : active.has(sourceId),
    )
    .map((item) => ({
      ...item,
      pattern: revisions.get(revisionKey(item))?.pattern ?? null,
      elapsedHours: item.startedAt && item.endedAt && hoursBetween(item.startedAt, item.endedAt),
    }));
  const finished = items.filter(({ endedAt }) => endedAt);
  const open = items.filter(({ endedAt }) => !endedAt);
  const elapsed = (kind: string) =>
    distribution(
      finished.flatMap((item) =>
        item.kind === kind && item.completedBy !== "none" ? (item.elapsedHours ?? []) : [],
      ),
    );
  return {
    window: {
      finished: finished.length,
      unknownStart: finished.filter(({ startedAt }) => !startedAt).length,
      onboardingHours: elapsed("onboarding"),
      repairHours: elapsed("repair"),
      completedBy: countBy(finished.map(({ completedBy }) => completedBy)),
      reasons: countBy(finished.map(({ reason }) => reason)),
      patterns: countBy(finished.map(({ pattern }) => pattern)),
    },
    current: {
      open: open.length,
      unknownStart: open.filter(({ startedAt }) => !startedAt).length,
      ageHours: distribution(
        open.flatMap(({ startedAt }) => (startedAt ? hoursBetween(startedAt, input.now) : [])),
      ),
    },
    items,
  };
}

/** Pure projection of stored events. docs/source-metrics.md defines every value. */
export function summarizeSourceMetrics(events: MetricInput) {
  const { now, from, to, sources, revisions } = events;
  const runs = events.runs.toSorted((a, b) => a.claimedAt.getTime() - b.claimedAt.getTime());
  const input = { ...events, runs };
  const kinds = Map.groupBy(sources, sourceKind);
  const automated = kinds.get("automated") ?? [];
  const failing = automated.filter(({ consecutiveFailures }) => consecutiveFailures > 0);
  const reviews = summarizeReviews(input);
  const maintenance = summarizeMaintenance(input);

  const slugs = new Map(sources.map(({ id, festivalSlug }) => [id, festivalSlug]));
  const patterns = new Map(revisions.map((item) => [revisionKey(item), item.pattern]));
  const retries = retriesIn(runs);
  const rows = Map.groupBy(
    runs.filter(({ claimedAt }) => claimedAt >= from && claimedAt < to),
    revisionKey,
  );
  const costs = runs.flatMap(({ cost }) => (cost ? [cost.finishedAt] : []));
  return {
    schemaVersion: 1,
    generatedAt: now,
    complete: events.complete,
    minimumSample: MIN_SAMPLE,
    costRecordedSince: costs[0] ?? null,
    current: {
      sources: Object.fromEntries(
        (["automated", "manual", "disabled", "retired"] as const).map((kind) => [
          kind,
          kinds.get(kind)?.length ?? 0,
        ]),
      ),
      ...summarizeCoverage(input, automated),
      reviews: reviews.current,
      unresolvedConflicts: unresolvedConflicts(runs, automated),
      drift: {
        failing: failing.length,
        deprecated: automated.filter(({ deprecatedAt }) => deprecatedAt).length,
        ageHours: distribution(
          failing.flatMap(({ failureStartedAt }) =>
            failureStartedAt ? hoursBetween(failureStartedAt, now) : [],
          ),
        ),
      },
      maintenance: maintenance.current,
    },
    window: {
      from,
      to,
      reviews: reviews.window,
      maintenance: maintenance.window,
      revisions: [...rows.values()]
        .map((group) => {
          const [{ sourceId, revision }] = group;
          return {
            festivalSlug: slugs.get(sourceId) ?? null,
            sourceId,
            revision,
            pattern: patterns.get(revisionKey(group[0])) ?? null,
            ...summarizeRevision(group, retries),
          };
        })
        .toSorted((a, b) => a.sourceId.localeCompare(b.sourceId) || a.revision - b.revision),
    },
    maintenanceItems: maintenance.items,
  };
}

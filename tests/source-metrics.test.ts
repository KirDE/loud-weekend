import assert from "node:assert/strict";
import test from "node:test";
import type { MaintenanceEvent } from "../lib/ingestion/source-maintenance-items.ts";
import {
  distribution,
  MIN_SAMPLE,
  summarizeSourceMetrics,
  type MetricInput,
  type MetricRun,
  type MetricSource,
} from "../lib/ingestion/source-metrics.ts";

const at = (value: string) => new Date(`2027-${value}Z`);
const later = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);

const source = (id: string, extra: Partial<MetricSource> = {}): MetricSource => ({
  id,
  festivalSlug: `festival-${id}`,
  editionId: `edition-${id}`,
  enabled: true,
  retired: false,
  claimable: true,
  revision: 1,
  consecutiveFailures: 0,
  failureStartedAt: null,
  deprecatedAt: null,
  ...extra,
});

type RunShape = {
  revision?: number;
  outcome?: string;
  reason?: string;
  seconds?: number;
  requests?: number;
  responseBytes?: number;
  verifiedFields?: string[];
};
/** One run with a cost record. A failed or deferred run stores no attempt. */
function run(sourceId: string, claimedAt: Date, shape: RunShape = {}): MetricRun {
  const { revision = 1, outcome = "unchanged", reason = null, seconds = 5 } = shape;
  const { requests = 1, responseBytes = 1000, verifiedFields = [] } = shape;
  const endedAt = later(claimedAt, seconds);
  return {
    sourceId,
    revision,
    claimedAt,
    current: true,
    cost: { finishedAt: endedAt, outcome, reason, requests, responseBytes },
    attempt:
      outcome === "unchanged"
        ? { status: "UNCHANGED", partial: false, endedAt, durationMs: seconds * 1000 }
        : null,
    verifiedFields,
    review: null,
  };
}
/** One run that needed a decision. */
function review(
  sourceId: string,
  claimedAt: Date,
  state: string,
  extra: { fields?: string[]; partial?: boolean; reviewedAt?: Date; conflicting?: boolean } = {},
): MetricRun {
  const { fields = [], partial = false, reviewedAt = later(claimedAt, 3600), conflicting } = extra;
  const base = run(sourceId, claimedAt, {
    outcome: partial ? "partialReview" : "reviewPending",
    verifiedFields: fields,
  });
  return {
    ...base,
    attempt: { status: "REVIEW", partial, endedAt: later(claimedAt, 5), durationMs: 5000 },
    review: {
      state,
      reviewedAt: state === "PENDING" ? null : reviewedAt,
      captureExpiresAt: later(claimedAt, 7 * 86_400),
      conflicting: conflicting ?? false,
    },
  };
}

const report = (input: Partial<MetricInput>) =>
  summarizeSourceMetrics({
    now: at("03-01T00:00:00"),
    from: at("02-01T00:00:00"),
    to: at("03-01T00:00:00"),
    complete: true,
    sources: [],
    runs: [],
    revisions: [],
    maintenance: [],
    ...input,
  });
type Report = ReturnType<typeof report>;
const groupOf = (value: Report, name: string) =>
  value.current.fieldGroups.find(({ group }) => group === name)!;

test("the documented repair compares the cost and the effort of two revisions", () => {
  const scope = { sourceId: "a", pattern: "linkedPages", fields: ["lineup", "ticketStatus"] };
  const result = report({
    sources: [source("a", { revision: 4 })],
    revisions: [
      { ...scope, revision: 3 },
      { ...scope, revision: 4 },
    ],
    runs: [
      run("a", at("02-03T10:00:00"), {
        revision: 3,
        outcome: "failed",
        reason: "http",
        seconds: 2,
        requests: 1,
        responseBytes: 0,
      }),
      run("a", at("02-03T11:00:00"), {
        revision: 3,
        outcome: "failed",
        reason: "deadline",
        seconds: 60,
        requests: 3,
        responseBytes: 40_000,
      }),
      run("a", at("02-04T10:00:00"), {
        revision: 4,
        requests: 2,
        responseBytes: 30_000,
        verifiedFields: ["lineup"],
      }),
    ],
    maintenance: [
      {
        type: "started",
        sourceId: "a",
        at: at("02-03T12:00:00"),
        kind: "repair",
        reason: "markupChanged",
        needsChange: true,
      },
      {
        type: "changed",
        sourceId: "a",
        at: at("02-04T09:00:00"),
        completedBy: "recipe",
        revision: 4,
      },
    ],
  });
  const row = { festivalSlug: "festival-a", sourceId: "a", pattern: "linkedPages" };
  assert.deepEqual(result.window.revisions, [
    {
      ...row,
      revision: 3,
      outcomes: { failed: 2 },
      verified: 0,
      reasons: { http: 1, deadline: 1 },
      limitReached: 1,
      cost: { runs: 2, recorded: 2, requests: 4, responseBytes: 40_000 },
      retries: { runs: 1, recorded: 1, requests: 3, responseBytes: 40_000 },
      durationMs: { count: 2, sample: "low", median: null, p90: null, max: 60_000 },
    },
    {
      ...row,
      revision: 4,
      outcomes: { unchanged: 1 },
      verified: 1,
      reasons: {},
      limitReached: 0,
      cost: { runs: 1, recorded: 1, requests: 2, responseBytes: 30_000 },
      retries: { runs: 1, recorded: 1, requests: 2, responseBytes: 30_000 },
      durationMs: { count: 1, sample: "low", median: null, p90: null, max: 5000 },
    },
  ]);
  assert.deepEqual(result.maintenanceItems, [
    {
      sourceId: "a",
      kind: "repair",
      reason: "markupChanged",
      startedAt: at("02-03T12:00:00"),
      changedAt: at("02-04T09:00:00"),
      endedAt: at("02-04T10:00:05"),
      completedBy: "recipe",
      revision: 4,
      pattern: "linkedPages",
      elapsedHours: 22,
    },
  ]);
  const { maintenance } = result.window;
  assert.deepEqual(maintenance.completedBy, { recipe: 1 });
  assert.deepEqual(maintenance.patterns, { linkedPages: 1 });
  assert.equal(maintenance.repairHours.max, 22);
  assert.equal(maintenance.onboardingHours.sample, "empty");
});

test("a line-up update with a failed ticket page advances only the line-up", () => {
  const input = {
    sources: [source("a")],
    revisions: [
      {
        sourceId: "a",
        revision: 1,
        pattern: "linkedPages",
        fields: ["lineup", "ordinaryAdmission"],
      },
    ],
  };
  const complete = run("a", at("02-09T00:00:00"), {
    verifiedFields: ["lineup", "ticketStatus", "ticketsUrl"],
    seconds: 0,
  });
  const before = report({ ...input, runs: [complete] });
  for (const name of ["lineup", "ticketStatus", "ticketLink"])
    assert.equal(groupOf(before, name).ageHours.max, 480);
  const update = review("a", at("02-27T23:59:55"), "PUBLISHED", {
    partial: true,
    fields: ["lineup"],
  });
  const after = report({ ...input, runs: [complete, update] });
  assert.equal(groupOf(after, "lineup").ageHours.max, 24);
  assert.equal(groupOf(after, "ticketStatus").ageHours.max, 480);
  assert.equal(groupOf(after, "ticketLink").ageHours.max, 480);
  assert.equal(groupOf(after, "dates").sources, 0, "the scope has no dates");

  // A result for another page or edition of the source, or one without a decision, advances nothing.
  for (const other of [
    { ...update, current: false },
    { ...review("a", at("02-27T23:59:55"), "PENDING") },
  ])
    assert.equal(
      groupOf(report({ ...input, runs: [complete, other] }), "lineup").ageHours.max,
      480,
    );
});

test("sources, missing scopes and missing costs are named and never counted as results", () => {
  const empty = report({});
  assert.equal(empty.costRecordedSince, null);
  assert.deepEqual(empty.window.revisions, []);
  assert.equal(empty.current.reviews.ageHours.sample, "empty");

  const old = run("a", at("02-02T00:00:00"));
  const result = report({
    sources: [
      source("a"),
      source("manual", { claimable: false, revision: null }),
      source("off", { enabled: false, claimable: false }),
      source("past", { retired: true }),
    ],
    revisions: [{ sourceId: "a", revision: 1, pattern: "singlePage", fields: null }],
    // An attempt from before the cost records, an interrupted run and one run with a record.
    runs: [
      { ...old, cost: null },
      { ...run("a", at("02-03T00:00:00")), cost: null, attempt: null },
      run("a", at("02-04T00:00:00"), { requests: 2, responseBytes: 10 }),
    ],
  });
  assert.deepEqual(result.current.sources, { automated: 1, manual: 1, disabled: 1, retired: 1 });
  assert.equal(result.current.unknownScope, 1);
  assert(result.current.fieldGroups.every(({ sources }) => sources === 0));
  assert.deepEqual(result.costRecordedSince, at("02-04T00:00:05"));
  const [row] = result.window.revisions;
  assert.deepEqual(row.outcomes, { unchanged: 2, unrecorded: 1 });
  assert.deepEqual(row.cost, { runs: 3, recorded: 1, requests: 2, responseBytes: 10 });
  assert.equal(row.durationMs.count, 2);
  // The window before the first record knows the duration but not the requests.
  const baseline = report({ to: at("02-03T00:00:00"), runs: [{ ...old, cost: null }] });
  assert.deepEqual(baseline.window.revisions[0].cost, {
    runs: 1,
    recorded: 0,
    requests: null,
    responseBytes: null,
  });
  assert.equal(baseline.window.revisions[0].durationMs.max, 5000);
});

test("a distribution and an acceptance rate need enough values", () => {
  const values = Array.from({ length: MIN_SAMPLE }, (_, index) => index + 1);
  assert.deepEqual(distribution(values.slice(1)), {
    count: MIN_SAMPLE - 1,
    sample: "low",
    median: null,
    p90: null,
    max: 10,
  });
  assert.deepEqual(distribution(values), {
    count: MIN_SAMPLE,
    sample: "sufficient",
    median: 5,
    p90: 9,
    max: 10,
  });
  const decided = (state: string, count: number) =>
    Array.from({ length: count }, () => review("a", at("02-10T00:00:00"), state));
  const reviews = (runs: MetricRun[]) => report({ sources: [source("a")], runs }).window.reviews;
  assert.deepEqual(reviews([...decided("PUBLISHED", 6), ...decided("REJECTED", 3)]), {
    opened: 9,
    accepted: 6,
    rejected: 3,
    superseded: 0,
    sample: "low",
    acceptanceRate: null,
  });
  // Superseded results and unchanged runs are no decisions about a result.
  const mixed = [
    ...decided("APPROVED", 8),
    ...decided("REJECTED", 2),
    ...decided("SUPERSEDED", 5),
    run("a", at("02-11T00:00:00")),
  ];
  assert.equal(reviews(mixed).acceptanceRate, 0.8);
});

test("open reviews, conflicts and failing sources show their age", () => {
  const sources = [
    source("a"),
    source("b", { consecutiveFailures: 2, failureStartedAt: at("02-26T00:00:00") }),
    source("manual", {
      claimable: false,
      consecutiveFailures: 9,
      failureStartedAt: at("01-01T00:00:00"),
    }),
  ];
  const rejected = review("a", at("02-10T00:00:00"), "REJECTED", { conflicting: true });
  const runs = [
    rejected,
    review("b", at("02-18T23:59:55"), "PENDING"),
    review("a", at("02-26T23:59:55"), "PENDING"),
    review("a", at("02-27T23:59:55"), "PENDING"),
  ];
  const { current } = report({ sources, runs });
  assert.deepEqual(
    { ...current.reviews, ageHours: current.reviews.ageHours.max },
    { pending: 3, stale: 2, ageHours: 240 },
  );
  assert.equal(current.unresolvedConflicts, 1);
  assert.deepEqual(
    { ...current.drift, ageHours: current.drift.ageHours.max },
    { failing: 1, deprecated: 0, ageHours: 72 },
  );
  const resolved = run("a", at("02-12T00:00:00"), { verifiedFields: ["lineup"] });
  assert.equal(report({ sources, runs: [rejected, resolved] }).current.unresolvedConflicts, 0);
});

test("maintenance ends with a verified run after the change and keeps an unknown start", () => {
  const hour = (value: number) => later(at("02-10T00:00:00"), value * 3600);
  const event = (value: number, shape: object) =>
    ({ sourceId: "a", at: hour(value), ...shape }) as MaintenanceEvent;
  const started = (value: number, kind: string, needsChange = true) =>
    event(value, { type: "started", kind, reason: "other", needsChange });
  const changed = (value: number, completedBy: string, revision: number | null = 2) =>
    event(value, { type: "changed", completedBy, revision });
  const verified = (value: number) =>
    run("a", hour(value), { seconds: 0, verifiedFields: ["lineup"] });
  const items = (maintenance: MaintenanceEvent[], runs: MetricRun[], enabled = true) =>
    report({ sources: [source("a", { enabled })], maintenance, runs }).maintenanceItems.map(
      ({ kind, completedBy, elapsedHours, endedAt }) => ({
        kind,
        completedBy,
        elapsedHours,
        open: !endedAt,
      }),
    );
  const item = { kind: "repair", completedBy: "recipe", elapsedHours: 5, open: false };

  // A run that was claimed before the change proves nothing about it.
  assert.deepEqual(
    items([started(0, "repair"), changed(3, "recipe")], [verified(1), verified(5)]),
    [item],
  );
  const early = { ...verified(2), cost: null, attempt: { ...verified(4).attempt! } };
  assert.deepEqual(items([started(0, "repair"), changed(3, "recipe")], [early]), [
    { ...item, elapsedHours: null, open: true },
  ]);
  // The larger kind of change names the item: a release can come with a new recipe.
  assert.deepEqual(
    items(
      [started(0, "repair"), changed(1, "codeRelease", null), changed(2, "binding")],
      [verified(5)],
    ),
    [{ ...item, completedBy: "codeRelease" }],
  );
  // Without a new recipe, the revision that ran on the new release shows the kind of source.
  const release = report({
    sources: [source("a")],
    revisions: [{ sourceId: "a", revision: 1, pattern: "pageSequence", fields: ["lineup"] }],
    maintenance: [started(0, "repair"), changed(1, "codeRelease", null)],
    runs: [verified(5)],
  }).window.maintenance;
  assert.deepEqual(release.completedBy, { codeRelease: 1 });
  assert.deepEqual(release.patterns, { pageSequence: 1 });
  // Nobody recorded the start of the first selection of a source.
  assert.deepEqual(items([changed(1, "recipe")], [verified(5)]), [
    { ...item, kind: null, elapsedHours: null },
  ]);
  // A failing source can recover by itself. Work on a running source ends only after a change.
  assert.deepEqual(items([started(0, "repair", false)], [verified(5)]), [
    { ...item, completedBy: "none" },
  ]);
  assert.deepEqual(items([started(0, "repair")], [verified(5)]), [
    { ...item, completedBy: "none", elapsedHours: null, open: true },
  ]);
  assert.deepEqual(
    items([started(0, "repair"), changed(1, "recipe"), event(4, { type: "closed" })], []),
    [{ ...item, completedBy: "none", elapsedHours: 4 }],
  );
  // Work on a source that somebody switched off is no longer open.
  assert.deepEqual(items([started(0, "onboarding", false)], [], false), []);

  // A recipe that only watches the page works when the page is unchanged.
  const watching = report({
    sources: [source("a")],
    revisions: [{ sourceId: "a", revision: 1, pattern: "singlePage", fields: [] }],
    maintenance: [started(0, "onboarding", false), changed(1, "recipe", 1)],
    runs: [run("a", hour(6), { seconds: 0 })],
  });
  assert.equal(watching.window.maintenance.onboardingHours.max, 6);
});

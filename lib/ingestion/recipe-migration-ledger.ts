import { reportSingleDocumentMigrationCase } from "./recipe-migration-case.ts";

type Report = ReturnType<typeof reportSingleDocumentMigrationCase>;
type Case = Parameters<typeof reportSingleDocumentMigrationCase>[0];
type Revisions = Parameters<typeof reportSingleDocumentMigrationCase>[1];
type Dispositions = Parameters<typeof reportSingleDocumentMigrationCase>[2];

const expectations = {
  unchanged: "noChanges",
  changed: "additions",
  failure: "blocked",
} as const;
type Scenario = keyof typeof expectations;
type RetainedCase = {
  input: Case;
  /** Independent pins from the approved retained material, not calculated by the ledger. */
  inputDigest: string;
  baselineDigest: string;
  dispositions?: Dispositions;
};

type Binding =
  | { sourceId: string; editionId: string; lane: "singleDocumentCatalogue" }
  | { sourceId: string; editionId: string | null; lane: "manual" | "unsupported" };

function reportScenario(
  scenario: Scenario,
  binding: Binding,
  item: RetainedCase | undefined,
  revisions: Revisions,
) {
  const record = (report: Report | null, blocker: string | null) => ({ scenario, report, blocker });
  if (!item) return record(null, "missingRetainedCase");
  if (item.input.sourceId !== binding.sourceId || item.input.editionId !== binding.editionId)
    return record(null, "sourceEditionMismatch");
  let report: Report;
  try {
    report = reportSingleDocumentMigrationCase(item.input, revisions, item.dispositions);
  } catch {
    return record(null, "caseNotReplayable");
  }
  const { legacy } = report.comparison.context;
  if (legacy.inputDigest !== item.inputDigest || legacy.baselineDigest !== item.baselineDigest)
    return record(null, "retainedPinMismatch");
  if (report.recipeLineupDecision !== expectations[scenario])
    return record(report, "unexpectedRecipeDecision");
  if (report.comparison.status === "unresolvedDifference")
    return record(report, "unresolvedDifference");
  return record(report, null);
}

/** Run only approved retained inputs provided by the caller. Never acquires or publishes evidence. */
export function buildSingleDocumentMigrationLedger(
  binding: Binding,
  revisions: Revisions,
  cases: Partial<Record<Scenario, RetainedCase>>,
) {
  const common = { version: 1 as const, binding, revisions };
  if (binding.lane !== "singleDocumentCatalogue") {
    return { ...common, status: binding.lane, cases: [] };
  }
  if (!binding.sourceId || !binding.editionId)
    throw new Error("Offline ledger requires an inventoried source and edition");
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev)))
    throw new Error("Offline ledger requires exact implementation commits");
  return {
    ...common,
    // Source-wide coverage, actual application and downstream work remain outside this lane.
    status: "blocked" as const,
    cases: (Object.keys(expectations) as Scenario[]).map((scenario) =>
      reportScenario(scenario, binding, cases[scenario], revisions),
    ),
  };
}

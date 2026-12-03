import { reportSingleDocumentMigrationCase } from "./recipe-migration-case.ts";

import {
  reportNovarockMigrationCase,
  type NovarockEffectsReceipt,
} from "./recipe-migration-novarock-report.ts";
import { reportOrganizerMigrationCase } from "./recipe-migration-organizer.ts";

type Catalogue = typeof reportSingleDocumentMigrationCase;
type Organizer = typeof reportOrganizerMigrationCase;
type Report = ReturnType<Catalogue | Organizer>;
type Revisions = Parameters<Catalogue>[1];
type Dispositions = Parameters<Catalogue>[2];

const expectations = {
  unchanged: "noChanges",
  changed: "additions",
  failure: "blocked",
} as const;
type Scenario = keyof typeof expectations;
type RetainedCase<Input> = {
  input: Input;
  /** Independent pins from the approved retained material, not calculated by the ledger. */
  inputDigest: string;
  baselineDigest: string;
  dispositions?: Dispositions;
};

type Binding =
  | { sourceId: string; editionId: string; lane: "singleDocumentCatalogue" | "organizerDiscovery" }
  | { sourceId: string; editionId: string | null; lane: "manual" | "unsupported" };

function reportScenario<Input>(
  scenario: Scenario,
  binding: Binding,
  item: RetainedCase<Input> | undefined,
  describe: (input: Input) => { sourceId: string; editionId: string },
  replay: (input: Input, dispositions: Dispositions) => Report,
  matchesExpected: (report: Report, input: Input, scenario: Scenario) => boolean,
) {
  const record = (report: Report | null, blocker: string | null) => ({ scenario, report, blocker });
  if (!item) return record(null, "missingRetainedCase");
  const { sourceId, editionId } = describe(item.input);
  if (sourceId !== binding.sourceId || editionId !== binding.editionId)
    return record(null, "sourceEditionMismatch");
  let report: Report;
  try {
    report = replay(item.input, item.dispositions);
  } catch {
    return record(null, "caseNotReplayable");
  }
  const { legacy } = report.comparison.context;
  if (legacy.inputDigest !== item.inputDigest || legacy.baselineDigest !== item.baselineDigest)
    return record(null, "retainedPinMismatch");
  if (!matchesExpected(report, item.input, scenario))
    return record(report, "unexpectedRecipeDecision");
  if (report.comparison.status === "unresolvedDifference")
    return record(report, "unresolvedDifference");
  return record(report, null);
}

function buildLedger<Input>(
  binding: Binding,
  revisions: Revisions,
  cases: Partial<Record<Scenario, RetainedCase<Input>>>,
  describe: Parameters<typeof reportScenario<Input>>[3],
  replay: Parameters<typeof reportScenario<Input>>[4],
  matchesExpected: Parameters<typeof reportScenario<Input>>[5],
) {
  const common = { version: 1 as const, binding, revisions };
  if (binding.lane === "manual" || binding.lane === "unsupported") {
    return { ...common, status: binding.lane, cases: [] };
  }
  if (!binding.sourceId || !binding.editionId)
    throw new Error("Offline ledger requires an inventoried source and edition");
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev)))
    throw new Error("Offline ledger requires exact implementation commits");
  return {
    ...common,
    // Source-wide coverage, actual application and downstream work remain outside these lanes.
    status: "blocked" as const,
    cases: (Object.keys(expectations) as Scenario[]).map((scenario) =>
      reportScenario(scenario, binding, cases[scenario], describe, replay, matchesExpected),
    ),
  };
}

/** Run only approved retained inputs provided by the caller. Never acquires or publishes evidence. */
export function buildSingleDocumentMigrationLedger(
  binding: Binding,
  revisions: Revisions,
  cases: Partial<Record<Scenario, RetainedCase<Parameters<Catalogue>[0]>>>,
) {
  if (binding.lane === "organizerDiscovery") throw new Error("Wrong migration ledger lane");
  return buildLedger(
    binding,
    revisions,
    cases,
    (input) => input,
    (input, dispositions) => reportSingleDocumentMigrationCase(input, revisions, dispositions),
    (report, _, scenario) =>
      "recipeLineupDecision" in report && report.recipeLineupDecision === expectations[scenario],
  );
}

export function buildOrganizerMigrationLedger(
  binding: Binding,
  revisions: Revisions,
  cases: Partial<Record<Scenario, RetainedCase<Parameters<Organizer>[0]>>>,
) {
  if (binding.lane === "singleDocumentCatalogue") throw new Error("Wrong migration ledger lane");
  return buildLedger(
    binding,
    revisions,
    cases,
    ({ source }) => ({ sourceId: source.id, editionId: source.editionId }),
    (input, dispositions) => reportOrganizerMigrationCase(input, revisions, dispositions),
    (report, input, scenario) => {
      if (!("recipeOrganizerDecision" in report)) return false;
      if (scenario === "failure") return report.recipeOrganizerDecision === "blocked";
      return (
        report.recipeOrganizerDecision === "planned" &&
        (report.observed.recipe === input.baseline.organizerName) === (scenario === "unchanged")
      );
    },
  );
}

type NovarockCase = RetainedCase<Parameters<typeof reportNovarockMigrationCase>[0]> & {
  effects?: NovarockEffectsReceipt;
};

/** The two-document fixture lane is deliberately incapable of admitting a source. */
export async function buildNovarockDiagnosticLedger(
  binding: { sourceId: string; editionId: string; lane: "novarockTwoDocument" },
  revisions: Revisions,
  cases: Partial<Record<Scenario, NovarockCase>>,
) {
  if (!binding.sourceId || !binding.editionId || binding.lane !== "novarockTwoDocument")
    throw new Error("Offline ledger requires an inventoried two-document binding");
  if (![revisions.legacy, revisions.recipe].every((rev) => /^[0-9a-f]{40}$/u.test(rev)))
    throw new Error("Offline ledger requires exact implementation commits");
  const records = [];
  for (const scenario of Object.keys(expectations) as Scenario[]) {
    const item = cases[scenario];
    const record = (
      blocker: string,
      report: Awaited<ReturnType<typeof reportNovarockMigrationCase>> | null = null,
    ) => ({ scenario, blocker, report });
    if (!item) {
      records.push(record("missingFixture"));
      continue;
    }
    const { sourceId, editionId } = item.input;
    if (sourceId !== binding.sourceId || editionId !== binding.editionId) {
      records.push(record("sourceEditionMismatch"));
      continue;
    }
    let report;
    try {
      report = await reportNovarockMigrationCase(item.input, revisions, item);
    } catch {
      records.push(record("caseNotReplayable"));
      continue;
    }
    const { legacy } = report.comparison.context;
    if (legacy.inputDigest !== item.inputDigest || legacy.baselineDigest !== item.baselineDigest) {
      records.push(record("fixturePinMismatch"));
      continue;
    }
    const { ticket, billing } = report.decisions;
    const matches =
      scenario === "failure"
        ? ticket.outcome === "matchingHttpFailure" && billing.lineupPlan?.status === "blocked"
        : billing.lineupPlan?.status === expectations[scenario] &&
          billing.matchingLineupAdditions === true &&
          ticket.outcome === "matchingStockDecision" &&
          (ticket.recipeChanges?.length === 0) === (scenario === "unchanged");
    records.push(
      record(
        !matches
          ? "unexpectedFixtureDecision"
          : report.comparison.status === "unresolvedDifference"
            ? "unresolvedDifference"
            : "fixtureNotAdmissionEvidence",
        report,
      ),
    );
  }
  return { version: 1 as const, binding, revisions, status: "blocked" as const, cases: records };
}

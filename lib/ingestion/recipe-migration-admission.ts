import type { Festival } from "../domain/festival.ts";
import { extractFestivalCandidate } from "./extract.ts";
import { fetchSource } from "./fetch.ts";
import {
  notificationEventsForChanges,
  reviewedAdmissionEffects,
  uniqueNotificationEvents,
} from "./notification-events.ts";
import { evaluateCandidate } from "./policy.ts";
import type { Capture, CaptureAcquisition, CaptureFailure } from "./recipes/capture.ts";
import type { RecipeCatalogueContext } from "./recipes/catalogue-context.ts";
import { recipeCollectionOutcome } from "./recipes/replay.ts";
import { projectLinkedAdmissionPlan } from "./recipes/review-linked-admission-plan.ts";
import { projectRecipeTicketPlan } from "./recipes/review-ticket-plan.ts";
import { validateRecipePair } from "./recipes/schema.ts";
import { prepareRecipeCaptureSet, replaySealedRecipe } from "./recipes/sealed-replay.ts";
import {
  compareMigrationProjections,
  migrationDigest,
  type MigrationDisposition,
} from "./recipe-migration-parity.ts";
import type { FestivalCandidate, FestivalSource } from "./types.ts";

type Baseline = Extract<RecipeCatalogueContext, { version: 4 }>;
type Case = {
  source: FestivalSource & { id: string; editionId: string; festivalId: string };
  current: Festival;
  baseline: Baseline;
  binding: unknown;
  recipe: unknown;
  captures: readonly Capture[];
  acquisition: readonly CaptureAcquisition[];
  homepageEvidence: "retained" | "fixture";
  failures?: readonly CaptureFailure[];
  expiresAt: string;
  replayAt: string;
  revisions: { legacy: string; recipe: string };
  dispositions?: readonly MigrationDisposition[];
};

const dates = (value?: Pick<FestivalCandidate, "startDate" | "endDate"> | null) => ({
  startDate: value?.startDate ?? null,
  endDate: value?.endDate ?? null,
});
const facts = (
  value?: Pick<FestivalCandidate, "startDate" | "endDate" | "ticketsUrl" | "ticketStatus">,
) => ({
  ...dates(value),
  ticketsUrl: value?.ticketsUrl ?? null,
  ticketStatus: value?.ticketStatus ?? null,
});
const omissions = (value: ReturnType<typeof facts>) =>
  Object.entries(value).flatMap(([field, item]) => (item === null ? [field] : []));
const fail = (reason: string) => ({ status: "blocked" as const, reason });

/** Reuse the actual legacy conditional fetch with an exact, closed in-memory transport. */
async function replayLegacyAdmission(input: Case, target: string, childStepId: string) {
  const { source, current, captures, failures } = input;
  const byUrl = new Map(captures.map((capture) => [capture.url, capture]));
  const requests: string[] = [];
  let observedAt = input.replayAt;
  let unexpected = false;
  const fetchImpl: typeof fetch = async (targetInput) => {
    const url = String(targetInput);
    requests.push(url);
    const capture = byUrl.get(url);
    if (capture) {
      observedAt = capture.observedAt;
      const response = new Response(capture.body, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
      Object.defineProperty(response, "url", { value: url });
      return response;
    }
    const failed = failures?.find(({ stepId }) => stepId === childStepId);
    if (url === target && failed) {
      if (failed.reason === "http") return new Response(null, { status: failed.status });
      throw new Error("Recorded acquisition failed");
    }
    unexpected = true;
    throw new Error("No retained response for this route");
  };
  try {
    const { response } = await fetchSource(source, { fetchImpl, maxAttempts: 1 });
    if (unexpected) return { requests, error: "legacyCaptureUnavailable" as const };
    if (!response.ok) return { requests, error: "fetch_error" as const };
    const candidate = extractFestivalCandidate(await response.text(), source, observedAt);
    return { requests, candidate, result: evaluateCandidate(current, candidate) };
  } catch {
    return {
      requests,
      error: unexpected ? ("legacyCaptureUnavailable" as const) : ("fetch_error" as const),
    };
  }
}

/** Compare retained inputs; neither the requested routes nor a checkout link is fetched. */
export async function reportAdmissionMigrationCase(input: Case) {
  const {
    source,
    current,
    baseline,
    captures,
    acquisition,
    failures,
    replayAt,
    expiresAt,
    revisions,
  } = input;
  const { binding, recipe } = validateRecipePair(input.binding, input.recipe);
  const [entry, child] = recipe.steps;
  const product = child?.fields.ordinaryAdmission;
  if (
    recipe.steps.length !== 2 ||
    binding.documentPaths.length !== 2 ||
    source.url !== binding.origin + binding.entryPath ||
    source.fetchUrl ||
    source.followLinkPattern ||
    source.headers ||
    source.festivalSlug !== current.slug ||
    source.editionId !== baseline.editionId ||
    source.festivalId !== baseline.festivalId ||
    source.editionYear !== baseline.year ||
    current.editionYear !== baseline.year ||
    binding.editionYear !== baseline.year ||
    baseline.version !== 4 ||
    (current.startDate ?? null) !== baseline.startDate ||
    (current.endDate ?? null) !== baseline.endDate ||
    current.ticketStatus.toUpperCase() !== baseline.tickets.ticketStatus ||
    (current.ticketsUrl ?? null) !== baseline.tickets.ticketsUrl ||
    !["fixture", "retained"].includes(input.homepageEvidence) ||
    ![revisions.legacy, revisions.recipe].every((revision) => /^[0-9a-f]{40}$/.test(revision)) ||
    entry.edition.kind !== "html" ||
    !entry.edition.dateRange ||
    child?.access.kind !== "link" ||
    child.access.from !== entry.id ||
    !product ||
    !("kind" in product) ||
    failures?.some(({ stepId }) => stepId !== child.id)
  )
    throw new Error(
      "Admission comparison requires the exact source, frozen edition and two-page proof",
    );

  const target = binding.origin + child.access.targetPath;
  const sealed = prepareRecipeCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    failures,
  );
  const replay = replaySealedRecipe(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    sealed.captures,
    replayAt,
  );
  if (replay.status !== "replayed") throw new Error("Admission recipe capture cannot be replayed");
  const { preview } = replay;
  const [homepage, ticketPage] = preview.steps;
  const legacy = await replayLegacyAdmission(
    { ...input, captures: sealed.captures },
    target,
    child.id,
  );
  const offlineMissingLink =
    !recipe.linkedAdmission &&
    ticketPage.outcome === "failed" &&
    ticketPage.reason === "linkEvidence" &&
    (ticketPage.linkFailure.kind === "missingMatch" ||
      ticketPage.linkFailure.kind === "differentTarget");
  const absentLink = ticketPage.outcome === "notApplicable" || offlineMissingLink;
  const homepageDates = homepage.outcome === "collected" ? homepage.dateRange : undefined;
  const ticketDates = ticketPage.outcome === "collected" ? ticketPage.dateRange : undefined;
  const chosenDates = ticketDates ?? (absentLink ? homepageDates : undefined);
  const observedStock = preview.observations.ordinaryAdmission;
  const stock = observedStock?.evidence.stepId === child.id ? observedStock : undefined;
  const recipeFacts = facts({
    startDate: chosenDates?.startDate,
    endDate: chosenDates?.endDate,
    ticketsUrl: ticketDates && ticketPage.discovery?.targetUrl === target ? target : undefined,
    ticketStatus:
      stock?.value === "available"
        ? "available"
        : stock?.value === "soldOut"
          ? "sold_out"
          : undefined,
  });
  const recipeOutcome = recipeCollectionOutcome(preview.steps);
  const datesMatch = Boolean(
    chosenDates &&
    chosenDates.startDate === baseline.startDate &&
    chosenDates.endDate === baseline.endDate &&
    homepageDates?.startDate === chosenDates.startDate &&
    homepageDates?.endDate === chosenDates.endDate,
  );
  const expectedRequests = [source.url, ...(ticketPage.discovery ? [target] : [])];
  const discoveryDiffers = expectedRequests.join("\n") !== legacy.requests.join("\n");
  const plan = () => {
    if (discoveryDiffers) return fail("legacyDiscoveryDiffers");
    if (recipeOutcome === "fetch_error")
      return fail(replay.acquisitionFailures?.length ? "fetchError" : "missingAcquisitionReceipt");
    if (!datesMatch) return fail("editionDatesMismatchOrUnproven");
    if (absentLink) return { status: "datesOnly" as const };
    if (recipeFacts.ticketsUrl !== baseline.tickets.ticketsUrl)
      return fail("ticketUrlRequiresReview");
    if (!stock) return { status: "stockUnknown" as const };
    return projectRecipeTicketPlan(
      {
        candidateId: sealed.sha256,
        captureId: sealed.sha256,
        manifestSha256: sealed.sha256,
        sourceId: source.id,
        pinId: sealed.sha256,
      },
      baseline,
      preview,
    );
  };
  const linkedApplicationPlan = () => {
    if (recipeOutcome === "fetch_error")
      return fail(replay.acquisitionFailures?.length ? "fetchError" : "missingAcquisitionReceipt");
    if (sealed.manifest.version !== 2 || !sealed.manifest.linkedAdmission)
      return fail("admissionEvidenceUnproven");
    return projectLinkedAdmissionPlan({
      candidateId: sealed.sha256,
      sourceId: source.id,
      attemptPinId: sealed.sha256,
      generation: 1,
      captureId: sealed.sha256,
      manifestSha256: sealed.sha256,
      baseline,
      observation: sealed.manifest.linkedAdmission,
      preview,
    });
  };
  const proofPlan = recipe.linkedAdmission ? linkedApplicationPlan() : plan();
  const protectedPlan =
    proofPlan.status === "planned" && "changes" in proofPlan ? proofPlan : undefined;
  const legacyFacts = facts(legacy.candidate);
  const legacyChanges = legacy.result?.changes ?? [];
  const legacyNotifications = legacy.result?.publishable
    ? notificationEventsForChanges(current, legacyChanges, legacy.result.fetchedAt)
    : [];
  const protectedEffects =
    protectedPlan &&
    reviewedAdmissionEffects(
      current,
      protectedPlan.changes,
      protectedPlan.observedAt,
      protectedPlan.observation.child?.stock,
    );
  const offlineChanges =
    proofPlan.status === "planned" && "changed" in proofPlan && proofPlan.changed
      ? [
          {
            kind: "ticket_status_changed",
            field: "ticketStatus",
            before: proofPlan.before.toLowerCase(),
            after: proofPlan.after.toLowerCase(),
            reviewRequired: false,
          },
        ]
      : [];
  const snapshot = {
    sourceId: source.id,
    editionId: baseline.editionId,
    editionYear: baseline.year,
    inputDigest: migrationDigest({
      manifest: sealed.manifest,
      homepageEvidence: input.homepageEvidence,
      replayAt,
      runtime: process.version,
    }),
    baselineDigest: migrationDigest({ source, current, baseline }),
  };
  const legacyDecision = {
    changes: legacyChanges,
    reviewReasons: legacy.error ? [legacy.error] : (legacy.result?.reviewReasons ?? []),
    publicationEligibility: legacy.result?.publishable ? "publishable" : "blockedOrUnchanged",
    proposedDownstreamWork: {
      notifications: recipe.linkedAdmission
        ? uniqueNotificationEvents(legacyNotifications)
        : legacyNotifications,
      playlistJobs: 0,
    },
  };
  const recipeDecision = {
    changes: protectedEffects?.changes ?? offlineChanges,
    reviewReasons:
      proofPlan.status === "blocked"
        ? [proofPlan.reason]
        : protectedPlan?.requiresDateCorrection
          ? ["dateCorrectionConfirmationRequired"]
          : [],
    publicationEligibility: !recipe.linkedAdmission
      ? "offlineOnly"
      : protectedPlan
        ? protectedPlan.changes.length
          ? "protectedApprovalRequired"
          : "protectedNoChange"
        : "blocked",
    proposedDownstreamWork: {
      notifications: protectedEffects?.notifications ?? [],
      playlistJobs: protectedEffects?.playlistJobs ?? 0,
    },
  };
  const evidence = {
    legacy: { requests: legacy.requests, fields: legacy.candidate?.evidence ?? [] },
    recipe: { steps: preview.steps },
  };
  const comparison = compareMigrationProjections(
    {
      snapshot,
      implementation: { adapter: "legacyAdmission", revision: revisions.legacy },
      extraction: {
        facts: legacyFacts,
        evidence: evidence.legacy,
        assertionScope: "ordinaryAdmission",
        completeness: legacy.error
          ? legacy.error
          : legacyFacts.ticketStatus
            ? "stockObserved"
            : "stockUnknown",
        conflicts: legacy.candidate?.warnings ?? [],
        omissions: omissions(legacyFacts),
      },
      decision: legacyDecision,
    },
    {
      snapshot,
      implementation: {
        adapter: "sealedAdmission",
        revision: revisions.recipe + ":" + sealed.manifest.pairSha256,
      },
      extraction: {
        facts: recipeFacts,
        evidence: evidence.recipe,
        assertionScope: "ordinaryAdmission",
        completeness: recipeOutcome,
        conflicts: proofPlan.status === "blocked" ? [proofPlan.reason] : [],
        omissions: omissions(recipeFacts),
      },
      decision: recipeDecision,
    },
    input.dispositions,
  );
  return {
    snapshot,
    proofPlan,
    comparison,
    legacyFacts,
    recipeFacts,
    evidence,
    decisions: { legacy: legacyDecision, recipe: recipeDecision },
    recipeOutcome,
    legacyRequests: legacy.requests,
    blockers: [
      ...(recipe.linkedAdmission
        ? ["linkedAdmissionProductionSelectionBlocked"]
        : ["operationalAdmissionUnavailable", "ticketReviewAuthorityAndNotificationParityPending"]),
      ...(input.homepageEvidence === "fixture" ? ["officialHomepageCaptureMissing"] : []),
      ...(offlineMissingLink ? ["nativeMissingLinkDispositionDiffers"] : []),
      ...(recipe.linkedAdmission && discoveryDiffers ? ["legacyDiscoveryDiffers"] : []),
    ],
  };
}

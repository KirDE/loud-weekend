import { z } from "zod";
import type { ReviewedAdmissionChange } from "../../catalog/publication.ts";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import { captureIdentity } from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";
import type { readSealedRecipeManifest } from "./sealed-replay.ts";

type Baseline = Extract<RecipeCatalogueContext, { version: 4 }>;
type Interval = Pick<Baseline, "startDate" | "endDate">;
type Manifest = NonNullable<ReturnType<typeof readSealedRecipeManifest>>;
type SealedAdmission = NonNullable<Extract<Manifest, { version: 2 }>["linkedAdmission"]>;
type Preview = ReturnType<typeof diagnoseRecipeReplay>;

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const linkedAdmissionIntent = z.strictObject({
  captureId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  manifestSha256: digest,
  decisionSha256: digest,
});
export const linkedAdmissionFields = z.enum(["startDate", "endDate", "ticketsUrl", "ticketStatus"]);
export const linkedAdmissionChanges = z
  .array(
    z.strictObject({
      field: linkedAdmissionFields,
      kind: z.enum(["date_changed", "tickets_changed", "ticket_status_changed"]),
      before: z.string().max(2048).optional(),
      after: z.string().min(1).max(2048),
      reviewRequired: z.boolean(),
      evidence: z.strictObject({
        url: captureIdentity.shape.url,
        observedAt: captureIdentity.shape.observedAt,
        excerpt: z.string().min(1).max(1024),
      }),
    }),
  )
  .max(4);

export function admissionDateCorrection(pinned: Interval, observed: Interval) {
  return (["startDate", "endDate"] as const).some(
    (field) => pinned[field] !== null && pinned[field] !== observed[field],
  );
}

export function linkedAdmissionDecisionDigest(input: {
  candidateId: string;
  sourceId: string;
  attemptPinId: string;
  generation: number;
  baseline: Baseline;
  observation: SealedAdmission;
  changes: ReviewedAdmissionChange[];
}) {
  return migrationDigest(input);
}

type AdmissionProofInput = {
  baseline: Baseline;
  observation: SealedAdmission;
  preview: Preview;
};

/** Reuse the same interpretation for selection checks and protected application. */
export function projectLinkedAdmissionChanges({
  baseline,
  observation,
  preview,
}: AdmissionProofInput) {
  const { homepage, link, child } = observation;
  const [entryStep, childStep] = preview.steps;
  const homeDocument = entryStep?.outcome === "collected" ? entryStep.evidence : undefined;
  const childDocument = childStep?.outcome === "collected" ? childStep.evidence : undefined;
  const blocked = <Reason extends string>(reason: Reason) => ({
    status: "blocked" as const,
    reason,
  });
  if (
    !homepage ||
    !link ||
    !homeDocument ||
    !childStep ||
    !preview.requiredCollectionComplete ||
    preview.editionYear !== baseline.year ||
    editionDateProblem(baseline.year, homepage.startDate, homepage.endDate) ||
    homepage.stepId !== homeDocument.stepId ||
    homepage.documentSha256 !== homeDocument.documentSha256 ||
    link.parentStepId !== homeDocument.stepId ||
    link.parentDocumentSha256 !== homeDocument.documentSha256
  )
    return blocked("admissionEvidenceUnproven");

  if (link.outcome === "approved") {
    if (
      !child ||
      !childDocument ||
      !childStep.discovery ||
      childStep.discovery.targetUrl !== link.targetUrl ||
      childDocument.url !== link.targetUrl ||
      childDocument.stepId !== child.stepId ||
      childDocument.documentSha256 !== child.documentSha256 ||
      child.startDate !== homepage.startDate ||
      child.endDate !== homepage.endDate
    )
      return blocked("admissionEvidenceUnproven");
  } else if (
    link.outcome !== "absent" ||
    childStep.outcome !== "notApplicable" ||
    childDocument ||
    child
  ) {
    return blocked("admissionEvidenceUnproven");
  }

  const requiresDateCorrection = admissionDateCorrection(baseline, homepage);
  if (requiresDateCorrection && !childDocument) return blocked("admissionDateCorrectionUnproven");
  const changes: ReviewedAdmissionChange[] = [];
  for (const field of ["startDate", "endDate"] as const) {
    const before = baseline[field];
    if (before === homepage[field]) continue;
    changes.push({
      field,
      kind: "date_changed",
      ...(before !== null && { before }),
      after: homepage[field],
      reviewRequired: before !== null,
      evidence: {
        url: homeDocument.url,
        observedAt: homeDocument.observedAt,
        excerpt: `${homepage.startDate} – ${homepage.endDate}`,
      },
    });
  }

  if (childDocument && child && baseline.tickets.ticketsUrl !== link.targetUrl) {
    const before = baseline.tickets.ticketsUrl;
    changes.push({
      field: "ticketsUrl",
      kind: "tickets_changed",
      ...(before !== null && { before }),
      after: link.targetUrl,
      reviewRequired: false,
      evidence: {
        url: homeDocument.url,
        observedAt: homeDocument.observedAt,
        excerpt: link.targetUrl,
      },
    });
  }
  const stock = preview.observations.ordinaryAdmission;
  if (child && childDocument && child.stock !== "unknown") {
    if (
      !stock ||
      stock.value !== child.stock ||
      stock.evidence.stepId !== child.stepId ||
      stock.evidence.documentSha256 !== child.documentSha256
    )
      return blocked("admissionEvidenceUnproven");
    const after = stock.value === "available" ? "available" : "sold_out";
    const before = baseline.tickets.ticketStatus.toLowerCase();
    if (before !== after)
      changes.push({
        field: "ticketStatus",
        kind: "ticket_status_changed",
        before,
        after,
        reviewRequired: false,
        evidence: {
          url: childDocument.url,
          observedAt: childDocument.observedAt,
          excerpt: stock.excerpt,
        },
      });
  } else if (stock) {
    return blocked("admissionEvidenceUnproven");
  }
  if (!linkedAdmissionChanges.safeParse(changes).success)
    return blocked("admissionEvidenceUnproven");

  return {
    status: "planned" as const,
    editionId: baseline.editionId,
    editionYear: baseline.year,
    observedAt: [homeDocument.observedAt, childDocument?.observedAt ?? ""].sort()[1],
    requiresDateCorrection,
    observation,
    changes,
  };
}

/** Bind the interpreted changes to a completed candidate's exact protected decision. */
export function projectLinkedAdmissionPlan(
  input: AdmissionProofInput & {
    candidateId: string;
    sourceId: string;
    attemptPinId: string;
    generation: number;
    captureId: string;
    manifestSha256: string;
  },
) {
  const projected = projectLinkedAdmissionChanges(input);
  if (projected.status !== "planned") return projected;
  const { status, ...proof } = projected;
  const {
    candidateId,
    sourceId,
    attemptPinId,
    generation,
    captureId,
    manifestSha256,
    baseline,
    observation,
  } = input;
  return {
    status,
    intent: {
      captureId,
      manifestSha256,
      decisionSha256: linkedAdmissionDecisionDigest({
        candidateId,
        sourceId,
        attemptPinId,
        generation,
        baseline,
        observation,
        changes: projected.changes,
      }),
    },
    ...proof,
  };
}

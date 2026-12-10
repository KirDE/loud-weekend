import { z } from "zod";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import type { verifyProgramDateEvidence } from "../recipe-program/date-evidence.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { projectReviewedDateChanges, requiresKnownDateCorrection } from "./review-date-changes.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const dateReviewKey = z.strictObject({
  captureId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  manifestSha256: digest,
});
export const dateReviewIntent = dateReviewKey.extend({ decisionSha256: digest });

type Baseline = Extract<RecipeCatalogueContext, { version: 4 }>;
type Observation = Extract<
  ReturnType<typeof verifyProgramDateEvidence>,
  { status: "verified" }
>["observation"];

/** Project the verified program observation through the existing protected date plan. */
export function projectDateReview(observation: Observation, entryUrl: string, baseline: Baseline) {
  const { url, observedAt, primaryStatement, startDate, endDate } = observation;
  if (url !== entryUrl || editionDateProblem(baseline.year, startDate, endDate))
    return { status: "blocked" as const, reason: "dateAcquisitionUnproven" as const };
  const interval = { startDate, endDate };
  const changes = projectReviewedDateChanges(baseline, interval, {
    url,
    observedAt,
    excerpt: primaryStatement,
  });
  return {
    status: "planned" as const,
    observation,
    changes,
    requiresDateCorrection: requiresKnownDateCorrection(baseline, interval),
  };
}

export function dateReviewDecision(
  key: z.infer<typeof dateReviewKey> & { candidateId: string },
  identity: { sourceId: string; attemptPinId: string; generation: number; completedAt: string },
  baseline: Baseline,
  plan: Extract<ReturnType<typeof projectDateReview>, { status: "planned" }>,
) {
  const { candidateId, captureId, manifestSha256 } = key;
  return {
    captureId,
    manifestSha256,
    decisionSha256: migrationDigest({
      candidateId,
      captureId,
      manifestSha256,
      identity,
      baseline,
      plan: {
        status: plan.status,
        observation: plan.observation,
        changes: plan.changes,
        requiresDateCorrection: plan.requiresDateCorrection,
      },
    }),
  };
}

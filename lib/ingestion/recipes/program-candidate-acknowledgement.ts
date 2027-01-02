import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { and } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../../database.ts";
import { candidateDatePayloadFits } from "../import-event-transport.mjs";
import { jsonDigest, type JsonValue } from "./json-digest.ts";
import {
  requiresProgramCandidateDateDecision,
  type FestivalCandidate,
  type IngestionResult,
} from "../types.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import type { ProgramCandidateReviewEvent } from "./import-event.ts";

export const programCandidateAcknowledgement = "ingestion.recipe.acknowledge-candidate";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const episode = z.strictObject({ observationSha256: digest, episodeSha256: digest });
const acknowledgement = z.strictObject({
  candidateId: z.string().min(1),
  captureId: z.uuidv4(),
  attemptPinId: z.uuidv4(),
  manifestSha256: digest,
  expectedYear: z.int(),
  publicationId: z.string().min(1).nullable(),
  diagnostic: z
    .union([
      episode.extend({ kind: z.literal("ordinaryAdmissionUnproven").optional() }),
      episode.extend({ kind: z.literal("completeCandidate"), planSha256: digest }),
    ])
    .optional(),
});
type Acknowledgement = z.infer<typeof acknowledgement>;
type Identity = Omit<Acknowledgement, "publicationId" | "diagnostic">;

export async function readProgramCandidateAcknowledgement(
  tx: DatabaseReader,
  { attemptId, ...expected }: Identity & { attemptId: string },
) {
  const [audit, duplicate] = await tx.orm.public.AdminAuditEntry.where({
    action: programCandidateAcknowledgement,
    target: attemptId,
  })
    .select("actorId", "actorLabel", "createdAt", "metadata")
    .limit(2)
    .all();
  const parsed = acknowledgement.safeParse(audit?.metadata);
  if (
    !audit ||
    duplicate ||
    audit.actorId !== null ||
    audit.actorLabel !== RECIPE_WORKER_LABEL ||
    !parsed.success ||
    Object.entries(expected).some(
      ([field, value]) => parsed.data[field as keyof Identity] !== value,
    )
  )
    return null;
  return { ...parsed.data, completedAt: audit.createdAt };
}

export function recordProgramCandidateAcknowledgement(
  tx: DatabaseReader,
  { attemptId, checkedAt, ...metadata }: Acknowledgement & { attemptId: string; checkedAt: Date },
) {
  return tx.orm.public.AdminAuditEntry.create({
    actorLabel: RECIPE_WORKER_LABEL,
    action: programCandidateAcknowledgement,
    target: attemptId,
    createdAt: checkedAt,
    metadata: acknowledgement.parse(metadata),
  });
}

function programDiagnosticDigest(normalized: unknown) {
  return jsonDigest(normalized as JsonValue);
}

export function diagnosticObservationMatches(
  ack: Acknowledgement,
  normalized: unknown,
  warnings: unknown,
) {
  const complete = ack.diagnostic?.kind === "completeCandidate";
  const diagnostic = (complete ? completeSummary : diagnosticSummary).safeParse(normalized);
  return (
    diagnostic.success &&
    isDeepStrictEqual(diagnostic.data.warnings, warnings) &&
    (ack.diagnostic?.kind !== "ordinaryAdmissionUnproven" ||
      isOrdinaryAdmissionWarning(normalized)) &&
    ack.publicationId === null &&
    ack.diagnostic?.observationSha256 === programDiagnosticDigest(normalized)
  );
}

const diagnosticSummary = z.object({
  warnings: z.array(z.string().max(2000)).min(1).max(80),
  observedEditionYears: z.array(z.int()).max(8),
});

const completeSummary = z.object({
  warnings: z.array(z.string()),
  evidence: z.array(z.unknown()).min(1),
});

// Keep ordered credits and the effective policy decision. A new fetch timestamp or
// unrelated page markup changes the sealed observation, not the unresolved facts.
function candidateFacts({ fetchedAt: _time, evidence, warnings, ...facts }: FestivalCandidate) {
  return {
    ...facts,
    evidence: evidence.map(({ field, sourceUrl }) => ({ field, sourceUrl })),
    warnings: [...new Set(warnings)].sort(),
  };
}

export function completeCandidateHoldDigest(
  observed: FestivalCandidate,
  result: IngestionResult,
  scopedReview = false,
) {
  if (
    result.publishable ||
    !result.reviewReasons.length ||
    !result.candidate.evidence.length ||
    (!scopedReview &&
      requiresProgramCandidateDateDecision(result) &&
      candidateDatePayloadFits(result.candidate, result.changes, result.candidate.evidence))
  )
    return undefined;
  return jsonDigest(
    JSON.parse(
      JSON.stringify({
        observed: candidateFacts(observed),
        effective: candidateFacts(result.candidate),
        changes: result.changes,
        reviewReasons: [...new Set(result.reviewReasons)].sort(),
      }),
    ),
  );
}

const heldAdmissionSummary = diagnosticSummary.extend({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  headliners: z.array(z.string()).optional(),
  lineup: z.array(z.string()).optional(),
  status: z.string().optional(),
  ticketsUrl: z.undefined().optional(),
  ticketStatus: z.undefined().optional(),
  ticketSupplement: z.undefined().optional(),
});

export function isOrdinaryAdmissionWarning(candidate: unknown) {
  return heldAdmissionSummary.safeParse(candidate).success;
}

function diagnosticSignature(normalized: unknown, kind?: "ordinaryAdmissionUnproven") {
  if (kind) {
    const admission = heldAdmissionSummary.safeParse(normalized);
    if (!admission.success) return null;
    const { startDate, endDate, headliners, lineup, status, warnings, observedEditionYears } =
      admission.data;
    return jsonDigest({
      kind,
      startDate,
      endDate,
      ...(headliners && { headliners: headliners.toSorted() }),
      ...(lineup && { lineup: lineup.toSorted() }),
      ...(status && { status }),
      warnings: [...new Set(warnings)].sort(),
      observedEditionYears: [...new Set(observedEditionYears)].sort((a, b) => a - b),
    });
  }
  const parsed = diagnosticSummary.safeParse(normalized);
  if (!parsed.success) return null;
  const { warnings, observedEditionYears } = parsed.data;
  return jsonDigest({
    warnings: [...new Set(warnings)].sort(),
    observedEditionYears: [...new Set(observedEditionYears)].sort((a, b) => a - b),
  });
}

/** Carry the episode only from the immediately preceding, acknowledged diagnostic of this source. */
export async function nextProgramDiagnostic(
  tx: DatabaseReader,
  scope: { sourceId: string; editionId: string; revision: number; generation: number },
  {
    candidateId,
    attemptPinId,
    expectedYear,
    completedAt,
    normalized,
    kind,
    completePlanSha256,
  }: {
    candidateId: string;
    attemptPinId: string;
    expectedYear: number;
    completedAt: Date;
    normalized: unknown;
    kind?: "ordinaryAdmissionUnproven";
    completePlanSha256?: string;
  },
) {
  const signature = completePlanSha256 ?? diagnosticSignature(normalized, kind);
  if (!signature) throw new Error("Missing staged program diagnostic");
  const { IngestionCandidate } = tx.orm.public;
  const current = await IngestionCandidate.where({ id: candidateId })
    .select("supersedesId", "normalized")
    .firstOrThrow();
  const observationSha256 = programDiagnosticDigest(normalized);
  if (programDiagnosticDigest(current.normalized) !== observationSha256)
    throw new Error("Staged program diagnostic changed");
  const previous =
    current.supersedesId &&
    (await IngestionCandidate.where({
      id: current.supersedesId,
      sourceYear: expectedYear,
      publishable: false,
      publishedAt: null,
    })
      .where((candidate) =>
        candidate.attempt.some((attempt) =>
          and(
            attempt.status.eq("REVIEW"),
            attempt.endedAt.lte(completedAt),
            attempt.recipeCapture.some((capture) =>
              and(
                capture.sourceId.eq(scope.sourceId),
                capture.revision.eq(scope.revision),
                capture.recordedBy.eq(RECIPE_WORKER_LABEL),
                capture.draft.some({ editionId: scope.editionId }),
                capture.pin.some({ generation: scope.generation }),
              ),
            ),
          ),
        ),
      )
      .select("id", "normalized", "warnings", "attemptId")
      .include("attempt", (attempt) =>
        attempt
          .select("endedAt")
          .include("recipeCapture", (capture) => capture.select("id", "pinId", "manifestSha256")),
      )
      .first());
  let priorEpisode: string | undefined;
  if (
    previous &&
    (completePlanSha256 || diagnosticSignature(previous.normalized, kind) === signature)
  ) {
    const { endedAt, recipeCapture: capture } = previous.attempt!;
    if (capture?.pinId) {
      const ack = await readProgramCandidateAcknowledgement(tx, {
        attemptId: previous.attemptId,
        candidateId: previous.id,
        captureId: capture.id,
        attemptPinId: capture.pinId,
        manifestSha256: capture.manifestSha256,
        expectedYear,
      });
      if (
        ack &&
        (completePlanSha256
          ? ack.diagnostic?.kind === "completeCandidate" && ack.diagnostic.planSha256 === signature
          : ack.diagnostic?.kind === kind) &&
        ack.completedAt >= endedAt &&
        ack.completedAt <= completedAt &&
        diagnosticObservationMatches(ack, previous.normalized, previous.warnings)
      )
        priorEpisode = ack.diagnostic?.episodeSha256;
    }
  }
  return {
    observationSha256,
    ...(completePlanSha256
      ? { kind: "completeCandidate" as const, planSha256: completePlanSha256 }
      : { kind }),
    episodeSha256:
      priorEpisode ??
      jsonDigest({
        sourceId: scope.sourceId,
        editionId: scope.editionId,
        revision: scope.revision,
        generation: scope.generation,
        firstAttemptPinId: attemptPinId,
        signature,
      }),
  };
}

export async function readProgramDiagnosticAcknowledgement(
  tx: DatabaseReader,
  event: ProgramCandidateReviewEvent,
  expectedYear: number,
  completedAt: string,
) {
  const { candidateId, captureId, attemptId, manifestSha256 } = event;
  const candidate = await tx.orm.public.IngestionCandidate.where({
    id: candidateId,
    sourceYear: expectedYear,
    publishable: false,
    publishedAt: null,
  })
    .select("attemptId", "normalized", "warnings")
    .include("evidence", (rows) => rows.count())
    .include("diffs", (rows) => rows.count())
    .first();
  const kind =
    event.decision === "completeCandidateHold"
      ? "completeCandidate"
      : event.decision === "admissionWarningHold"
        ? "ordinaryAdmissionUnproven"
        : undefined;
  if (!candidate || (kind ? !candidate.evidence : candidate.evidence || candidate.diffs))
    return null;
  const ack = await readProgramCandidateAcknowledgement(tx, {
    attemptId: candidate.attemptId,
    candidateId,
    captureId,
    attemptPinId: attemptId,
    manifestSha256,
    expectedYear,
  });
  return ack?.diagnostic &&
    ack.diagnostic.kind === kind &&
    ack.completedAt.toISOString() === completedAt &&
    diagnosticObservationMatches(ack, candidate.normalized, candidate.warnings)
    ? ack.diagnostic
    : null;
}

import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { publishAgentCampingResolution } from "../../catalog/publication.ts";
import { migrationDigest } from "../recipe-migration-parity.ts";
import { fingerprint } from "../agent-contract.ts";
import { currentCampingEvidence } from "../camping-candidate.ts";
import type { FestivalCandidate } from "../types.ts";
import type { ProgramCandidateReviewEvent } from "./import-event.ts";
import { approvalSource, lockProgramReviewEvent } from "./program-candidate-event.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

const unproven = { status: "blocked", reason: "candidateDecisionUnproven" } as const;

/** Recheck the sealed observation, staged projection and current guidance together before approval. */
export async function reviewProgramCampingEvent(
  db: PrismaClient,
  {
    actorId,
    event,
    decisionSha256,
  }: { actorId: string; event: ProgramCandidateReviewEvent; decisionSha256?: string },
) {
  if (event.decision !== "camping") return { status: "blocked", reason: "eventMismatch" } as const;
  const { candidateId, captureId, manifestSha256 } = event;
  return db.$transaction(
    async (tx) => {
      const locked = await lockProgramReviewEvent(tx, actorId, event, decisionSha256);
      if (locked.status !== "locked") return locked;
      const { completedAt, match } = locked;
      const { attempt, baseline, checkedAt } = match;
      const candidate: FestivalCandidate | undefined = match.programCandidate;
      if (
        !candidate?.camping ||
        !match.programReviewOnly ||
        match.programDiagnostic ||
        baseline.version !== 5 ||
        candidate.fetchedAt > completedAt ||
        completedAt > checkedAt ||
        !currentCampingEvidence(candidate.fetchedAt, new Date(checkedAt))
      )
        return unproven;
      const { camping } = candidate;
      const pending = await tx.ingestionCandidate.findUniqueOrThrow({
        where: { id: candidateId },
        select: {
          normalized: true,
          warnings: true,
          _count: { select: { diffs: true } },
          evidence: {
            select: {
              field: true,
              sourceUrl: true,
              observedAt: true,
              adapter: true,
              excerpt: true,
              contentHash: true,
              observedValue: true,
            },
          },
        },
      });
      const [evidence] = candidate.evidence;
      if (
        !isDeepStrictEqual(pending.normalized, candidate) ||
        pending._count.diffs ||
        !isDeepStrictEqual(pending.warnings, []) ||
        !isDeepStrictEqual(pending.evidence, [
          { ...evidence, observedAt: new Date(candidate.fetchedAt), observedValue: camping },
        ])
      )
        return unproven;
      const rows = await tx.editionCampingFact.findMany({
        where: {
          editionId: attempt.editionId,
          field: { in: camping.facts.map((fact) => fact.field) },
        },
        orderBy: { field: "asc" },
      });
      if (rows.some((row) => row.checkedOn.toISOString().slice(0, 10) > camping.checkedOn))
        return unproven;
      const documents = [
        {
          url: evidence.sourceUrl,
          observedAt: evidence.observedAt,
          contentHash: evidence.contentHash,
        },
      ];
      const campingFingerprint = fingerprint({ camping, evidence: documents });
      const intent = {
        captureId,
        manifestSha256,
        decisionSha256: migrationDigest({
          event,
          completedAt,
          baseline,
          campingFingerprint,
          prior: JSON.parse(JSON.stringify(rows)),
        }),
      };
      if (decisionSha256 === undefined)
        return {
          status: "ready" as const,
          intent,
          camping,
          campingFingerprint,
          evidence,
          requiresCampingApproval: true,
          binding: {
            editionId: attempt.editionId,
            editionYear: baseline.year,
            festivalSlug: match.festivalSlug,
            revision: attempt.revision,
            generation: attempt.generation,
          },
        };
      if (intent.decisionSha256 !== decisionSha256)
        return { status: "blocked", reason: "intentMismatch" } as const;
      const publication = await publishAgentCampingResolution(tx, {
        sourceId: recipeReviewPublicationKey(candidateId),
        camping,
        evidence: { intent, event, fingerprint: campingFingerprint, documents },
      });
      const approval = await recordRecipeApproval(tx, {
        actorId,
        candidateId,
        checkedAt,
        action: programCandidateApprovalAction,
        publicationId: publication?.id ?? null,
        metadata: {
          intent,
          attemptPinId: attempt.id,
          completedAt,
          eventId: event.eventId,
          camping: true,
        },
      });
      return { ...approval, ...approvalSource };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

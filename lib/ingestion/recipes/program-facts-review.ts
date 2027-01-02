import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { publishAgentEditionFacts } from "../../catalog/publication.ts";
import { jsonDigest } from "./json-digest.ts";
import { fingerprint } from "../agent-contract.ts";
import {
  currentEditionFactEvidence,
  editionFactsIn,
  isEditionFactDecision,
  matchesEditionFactDecision,
  storedEditionFacts,
} from "../edition-facts.ts";
import type { FestivalCandidate } from "../types.ts";
import { within } from "../../transaction-bridge.ts";
import type { ProgramCandidateReviewEvent } from "./import-event.ts";
import { approvalSource, lockProgramReviewEvent } from "./program-candidate-event.ts";
import {
  programCandidateApprovalAction,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

const unproven = { status: "blocked", reason: "candidateDecisionUnproven" } as const;

/** Recheck the sealed observation, staged projection and current guidance together before approval. */
export async function reviewProgramFactsEvent(
  db: PrismaClient,
  {
    actorId,
    event,
    decisionSha256,
  }: { actorId: string; event: ProgramCandidateReviewEvent; decisionSha256?: string },
) {
  if (!isEditionFactDecision(event.decision))
    return { status: "blocked", reason: "eventMismatch" } as const;
  const { candidateId, captureId, manifestSha256 } = event;
  return db.$transaction(
    async (tx) => {
      const locked = await lockProgramReviewEvent(tx, actorId, event, decisionSha256);
      if (locked.status !== "locked") return locked;
      const { completedAt, match } = locked;
      const { attempt, baseline, checkedAt } = match;
      const candidate: FestivalCandidate | undefined = match.programCandidate;
      const facts = candidate && editionFactsIn(candidate);
      if (
        !facts ||
        !matchesEditionFactDecision(candidate, event.decision) ||
        !match.programReviewOnly ||
        match.programDiagnostic ||
        baseline.version !== 5 ||
        candidate.fetchedAt > completedAt ||
        completedAt > checkedAt ||
        !currentEditionFactEvidence(candidate.fetchedAt, new Date(checkedAt))
      )
        return unproven;
      const { kind, value: observation } = facts;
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
          { ...evidence, observedAt: new Date(candidate.fetchedAt), observedValue: observation },
        ])
      )
        return unproven;
      const rows = await storedEditionFacts(await within(tx), candidate);
      if (rows.some((row) => row.checkedOn > observation.checkedOn)) return unproven;
      const documents = [
        {
          url: evidence.sourceUrl,
          observedAt: evidence.observedAt,
          contentHash: evidence.contentHash,
        },
      ];
      const factsFingerprint = fingerprint({ [kind]: observation, evidence: documents });
      const intent = {
        captureId,
        manifestSha256,
        decisionSha256: jsonDigest({
          event,
          completedAt,
          baseline,
          [`${kind}Fingerprint`]: factsFingerprint,
          prior: JSON.parse(JSON.stringify(rows)),
        }),
      };
      if (decisionSha256 === undefined)
        return {
          status: "ready" as const,
          intent,
          evidence,
          // The released review client expects these names for camping.
          ...(kind === "camping"
            ? {
                camping: observation,
                campingFingerprint: factsFingerprint,
                requiresCampingApproval: true,
              }
            : { factKind: kind, observation, factsFingerprint, requiresFactsApproval: true }),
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
      const publication = await publishAgentEditionFacts(await within(tx), {
        sourceId: recipeReviewPublicationKey(candidateId),
        ...facts,
        observedAt: candidate.fetchedAt,
        actorId,
        evidence: { intent, event, fingerprint: factsFingerprint, documents },
      });
      const approval = await recordRecipeApproval(await within(tx), {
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
          ...(kind === "camping" ? { camping: true } : { editionFacts: kind }),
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

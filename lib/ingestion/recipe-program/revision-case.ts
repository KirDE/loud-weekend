import type { Prisma } from "@prisma/client";
import { editionFactsIn } from "../edition-facts.ts";
import { jsonDigest } from "../recipes/json-digest.ts";
import { sha256Text } from "../recipes/capture.ts";
import { readRecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import { loadApplicableStoredRecipeDraft } from "../recipes/drafts.ts";
import {
  readProgramCandidateEvent,
  readProgramRepairEvent,
  type ProgramCandidateReviewEvent,
  type ProgramRepairEvent,
} from "../recipes/import-event.ts";
import {
  programCatalogueVersion,
  programPairSha256,
  programSelectionTarget,
  readProgramSelectionProof,
  readProgramSelectionSource,
  type StoredProgramDraft,
} from "../recipes/program-selection.ts";
import {
  lockCompletedRecipeCandidate,
  lockRecipeReviewAdministrator,
} from "../recipes/review-preflight.ts";
import { readRecipeSourceAuthority } from "../recipes/source-authority.ts";
import { readCurrentRepairFailure, readRepairCapture, repairBlocked } from "./repair-case.ts";
import { reviewsPageSequenceRoster } from "./stored-verification.ts";
import { within } from "../../transaction-bridge.ts";

export type ProgramRevisionEvent = ProgramCandidateReviewEvent | ProgramRepairEvent;
export const programRevisionAction = "ingestion.recipe.program-revision.prepared";
export const revisionActorLabel = "importer-recipe-operator";

const noReply = (reason: string) => ({ ...repairBlocked(reason), noReply: true as const });

/** Load the observation named by an event together with the exact recipe that produced it. */
export async function readProgramRevisionCase(
  tx: Prisma.TransactionClient,
  { actorId, event }: { actorId: string; event: ProgramRevisionEvent },
) {
  const { sourceId } = event;
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  if (event.profile === "program-repair") {
    if (!(await readProgramRepairEvent(await within(tx), event))) return noReply("eventNotCurrent");
    const { failureAuditId } = event;
    const failure = await readCurrentRepairFailure(tx, { actorId, sourceId, failureAuditId });
    if (failure.status === "blocked") return failure;
    const { draft, authority, scopeApproval, failed, baseline, pin, reason } = failure;
    return bindRevisionCase({
      event,
      reason,
      draft,
      authority,
      scopeApproval,
      capture: failed,
      baseline,
      generation: pin.generation,
    });
  }

  const completedAt = await readProgramCandidateEvent(await within(tx), event);
  if (!completedAt) return noReply("eventNotCurrent");
  const { candidateId, captureId, manifestSha256 } = event;
  const match = await lockCompletedRecipeCandidate(await within(tx), {
    actorId,
    candidateId,
    captureId,
    manifestSha256,
    profile: "candidate",
  });
  if (match.status !== "applicationMatch") return noReply(match.reason);
  const { attempt } = match;
  if (
    attempt.id !== event.attemptId ||
    attempt.sourceId !== sourceId ||
    attempt.editionId !== event.editionId ||
    attempt.generation !== event.generation ||
    completedAt !== match.completedAt
  )
    return noReply("eventNotCurrent");
  const { revision, generation, editionId } = attempt;
  const draft = await loadApplicableStoredRecipeDraft(await within(tx), { sourceId, revision });
  const proof = await readProgramSelectionProof(await within(tx), sourceId, draft, generation);
  const source = await readProgramSelectionSource(await within(tx), sourceId, draft);
  const capture = await readRepairCapture(tx, actorId, captureId, match.checkedAt);
  if (!proof || !source || !capture) return repairBlocked("captureUnavailable");
  return bindRevisionCase({
    event,
    reason: event.decision ?? "candidateReview",
    draft,
    authority: proof.authority,
    scopeApproval: await readRecipeSourceAuthority(await within(tx), source.scopeKey),
    capture,
    baseline: await readRecipeCatalogueContext(
      await within(tx),
      editionId,
      programCatalogueVersion(proof.authority),
    ),
    generation,
  });
}

type FailureCase = Extract<
  Awaited<ReturnType<typeof readCurrentRepairFailure>>,
  { status: "failure" }
>;
type CaseInput = Pick<FailureCase, "draft" | "authority" | "scopeApproval" | "baseline"> & {
  event: ProgramRevisionEvent;
  reason: string;
  capture: FailureCase["failed"];
  generation: number;
};

function bindRevisionCase({ authority, scopeApproval, ...input }: CaseInput) {
  if (!("profile" in authority) || !scopeApproval) return repairBlocked("unsupportedScope");
  const { event, draft, capture, baseline, generation } = input;
  return {
    status: "current" as const,
    ...input,
    authority,
    scopeApproval,
    caseSha256: jsonDigest({
      event,
      generation,
      pairSha256: programPairSha256(draft),
      manifestSha256: capture.manifestSha256,
      baseline,
    }),
  };
}

export type ProgramRevisionCase = Extract<
  Awaited<ReturnType<typeof readProgramRevisionCase>>,
  { status: "current" }
>;

/**
 * Keep the approved scope for a new pair. The author also wrote the new check, so added artists
 * wait for a separate signed decision wherever that decision exists.
 */
export function revisedAuthority(
  { authority }: Pick<ProgramRevisionCase, "authority">,
  { recipe }: StoredProgramDraft,
) {
  const { evidenceAuthority } = authority;
  const { storedVerification } = evidenceAuthority;
  if (!recipe.verification) return authority;
  const facts = editionFactsIn(evidenceAuthority);
  if (facts) {
    const approved = { ...facts.value, sha256: sha256Text(recipe.verification) };
    return { ...authority, evidenceAuthority: { ...evidenceAuthority, [facts.kind]: approved } };
  }
  if (!storedVerification) return authority;
  const verified = { ...storedVerification, sha256: sha256Text(recipe.verification) };
  const reviewed = { ...verified, reviewLineupChanges: true as const };
  const holdsArtists =
    !verified.reviewOnly && !verified.partialAnnouncement && reviewsPageSequenceRoster(reviewed);
  return {
    ...authority,
    evidenceAuthority: {
      ...evidenceAuthority,
      storedVerification: holdsArtists ? reviewed : verified,
    },
  };
}

/** Recheck a prepared revision while the selection is locked. It replaces the reviewed recipe only. */
export async function checkPreparedProgramRevision(
  tx: Prisma.TransactionClient,
  {
    actorId,
    sourceId,
    expectedGeneration,
    preparationId,
    target,
  }: {
    actorId: string;
    sourceId: string;
    expectedGeneration: number;
    preparationId: string;
    target: unknown;
  },
) {
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: preparationId,
      resourceKey: sourceId,
      action: programRevisionAction,
      actorId,
      actorLabel: revisionActorLabel,
    },
    select: { afterValue: true, metadata: true },
  });
  const prepared = audit?.afterValue as { caseSha256: string; targetSha256: string } | undefined;
  const { event } = (audit?.metadata ?? {}) as { event?: ProgramRevisionEvent };
  if (!prepared || event?.sourceId !== sourceId) return false;
  const current = await readProgramRevisionCase(tx, { actorId, event });
  return (
    current.status === "current" &&
    current.generation === expectedGeneration &&
    current.caseSha256 === prepared.caseSha256 &&
    revisionTargetSha256(target) === prepared.targetSha256
  );
}

export function revisionTargetSha256(target: unknown) {
  const { revision, captures, programEvidence } = programSelectionTarget.parse(target);
  return jsonDigest({
    revision,
    programEvidence,
    documents: captures.map(({ url, body }) => [url, sha256Text(body)]),
  });
}

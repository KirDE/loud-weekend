import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { fingerprint } from "../agent-contract.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  matchRecipeRejectionReceipt,
  matchesRecipeStagingAudit,
  readRecipeRejectionReceipt,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
} from "./review-receipt.ts";
import { readSealedRecipeManifest, readSealedRecipePair } from "./sealed-replay.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const archiveEpisodeId = z.string().regex(/^[0-9a-f]{64}$/);
const scope = z.strictObject({
  sourceId: id,
  editionId: id,
  revision: z.int().positive(),
  generation: z.int().positive(),
  evidenceSha256: archiveEpisodeId,
});
export const archiveReviewEpisode = scope.extend({
  version: z.literal(1),
  firstAttemptPinId: z.uuidv4(),
  attemptPinId: z.uuidv4(),
  candidateId: id,
  captureId: z.uuidv4(),
  manifestSha256: archiveEpisodeId,
});
export type ArchiveEpisode = z.infer<typeof archiveReviewEpisode>;
type ArchiveScope = z.infer<typeof scope>;
type CurrentReview = Pick<
  ArchiveEpisode,
  "attemptPinId" | "candidateId" | "captureId" | "manifestSha256"
>;

const episodeKey = (sourceId: string) => "recipe-archive-episode-" + sourceId;

export function archiveReviewEvidence(
  manifest: ReturnType<typeof readSealedRecipeManifest>,
  sourceUrl: string,
) {
  if (
    manifest?.version !== 2 ||
    manifest.archiveWatch?.outcome !== "review" ||
    manifest.documents.length !== 1 ||
    manifest.documents[0].format !== "html" ||
    manifest.documents[0].url !== sourceUrl
  )
    return undefined;
  return fingerprint({
    version: 1,
    pairSha256: manifest.pairSha256,
    sourceUrl,
    documentSha256: manifest.documents[0].sha256,
    reason: manifest.archiveWatch.reason,
  });
}

export function archiveEpisodeEventId(episode: ArchiveEpisode) {
  return fingerprint({
    version: episode.version,
    kind: "archive-review",
    sourceId: episode.sourceId,
    editionId: episode.editionId,
    revision: episode.revision,
    generation: episode.generation,
    evidenceSha256: episode.evidenceSha256,
    firstAttemptPinId: episode.firstAttemptPinId,
  });
}

export async function readArchiveReviewEpisode(tx: Prisma.TransactionClient, sourceId: string) {
  const row = await tx.operationalState.findUnique({ where: { key: episodeKey(sourceId) } });
  const parsed = archiveReviewEpisode.safeParse(row?.payload);
  return parsed.success && parsed.data.sourceId === sourceId ? parsed.data : null;
}

const sameEvidence = (episode: ArchiveEpisode, scope: ArchiveScope) =>
  episode.sourceId === scope.sourceId &&
  episode.editionId === scope.editionId &&
  episode.revision === scope.revision &&
  episode.generation === scope.generation &&
  episode.evidenceSha256 === scope.evidenceSha256;

/** Call only in the fenced source acknowledgement transaction. */
export async function advanceArchiveReviewEpisode(
  tx: Prisma.TransactionClient,
  scope: ArchiveScope,
  current: CurrentReview,
) {
  const prior = await readArchiveReviewEpisode(tx, scope.sourceId);
  const retained =
    prior && sameEvidence(prior, scope) ? await readArchiveEpisodeCandidate(tx, prior) : null;
  const key = episodeKey(scope.sourceId);
  const payload = archiveReviewEpisode.parse({
    ...scope,
    ...current,
    version: 1,
    firstAttemptPinId:
      prior && retained?.reviewState === "PENDING" ? prior.firstAttemptPinId : current.attemptPinId,
  });
  await tx.operationalState.upsert({
    where: { key },
    create: { key, payload },
    update: { payload },
  });
}

/** A confirmed quiet observation closes the episode. Stale generations are fenced independently. */
export function closeArchiveReviewEpisode(tx: Prisma.TransactionClient, sourceId: string) {
  return tx.operationalState.deleteMany({ where: { key: episodeKey(sourceId) } });
}

/** Verify the episode's immutable candidate lineage even if its capture body has expired. */
export async function readArchiveEpisodeCandidate(
  tx: Prisma.TransactionClient,
  episode: ArchiveEpisode,
) {
  const candidate = await readStagedRecipeDecisionCandidate(tx, episode.candidateId);
  const lineage = recipeCandidateLineage(candidate);
  if (
    !candidate ||
    !lineage ||
    candidate.publishable ||
    candidate.publishedAt ||
    (candidate.reviewState !== "PENDING" && candidate.reviewState !== "REJECTED") ||
    (candidate.reviewState === "PENDING" &&
      (candidate.reviewedAt || candidate.reviewActor !== null)) ||
    lineage.sourceId !== episode.sourceId ||
    lineage.editionId !== episode.editionId ||
    lineage.revision !== episode.revision ||
    lineage.generation !== episode.generation ||
    lineage.attemptPinId !== episode.attemptPinId ||
    lineage.captureId !== episode.captureId ||
    lineage.manifestSha256 !== episode.manifestSha256 ||
    !(await matchesRecipeStagingAudit(tx, episode.candidateId, lineage))
  )
    return null;
  const capture = await tx.importerRecipeCaptureRun.findUnique({
    where: { id: episode.captureId, recordedBy: RECIPE_WORKER_LABEL },
    select: { manifest: true, draft: { select: { binding: true, recipe: true } } },
  });
  const manifest = readSealedRecipeManifest(capture?.manifest, episode.manifestSha256);
  if (
    !capture ||
    !manifest ||
    archiveReviewEvidence(manifest, candidate.attempt.requestedUrl) !== episode.evidenceSha256
  )
    return null;
  const pair = readSealedRecipePair(
    capture.draft.binding,
    capture.draft.recipe,
    manifest.pairSha256,
  );
  return pair?.recipe.steps[0].archiveWatch &&
    pair.binding.origin + pair.binding.entryPath === candidate.attempt.requestedUrl
    ? candidate
    : null;
}

/** Only an exact, verified durable rejection can settle a later identical observation. */
export async function readSettledArchiveReview(tx: Prisma.TransactionClient, scope: ArchiveScope) {
  const prior = await readArchiveReviewEpisode(tx, scope.sourceId);
  if (!prior || !sameEvidence(prior, scope)) return null;
  const candidate = await readArchiveEpisodeCandidate(tx, prior);
  if (candidate?.reviewState !== "REJECTED") return null;
  const receipt = await readRecipeRejectionReceipt(tx, prior.candidateId);
  const rejection = matchRecipeRejectionReceipt(candidate, receipt);
  return rejection
    ? {
        eventId: archiveEpisodeEventId(prior),
        candidateId: prior.candidateId,
        auditId: rejection.auditId,
      }
    : null;
}

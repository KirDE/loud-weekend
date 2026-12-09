import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { publishReviewedLineupAdditions } from "../../catalog/publication.ts";
import {
  finalLineupBlocksAdditions,
  hasRosterOnlyIdentityProof,
  MAX_ROSTER_PROOF_ARTISTS,
  planLineupReview,
  prepareLineupReview,
} from "./review-lineup-plan.ts";
import { lockLinkedRecipeIdentities, readLinkedRecipeIdentities } from "./review-identities.ts";
import { requireRecipeAdministrator } from "./drafts.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  lineupApprovalAction,
  lineupDecisionIntent,
  lineupIdentitySelection,
  readRecipeApproval,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

function readRosterIdentityIndex(tx: Prisma.TransactionClient) {
  // A roster-only mapping still needs a unique global owner. Fail closed if
  // the snapshot cannot prove uniqueness within the bounded read.
  return tx.artist.findMany({
    orderBy: { id: "asc" },
    take: MAX_ROSTER_PROOF_ARTISTS + 1,
    select: { id: true, slug: true, name: true, aliases: true, identityState: true },
  });
}

/** Preview only: an administrator must deliberately select IDs and compare sealed billing evidence. */
export function inspectRecipeLineupIdentities(
  db: PrismaClient,
  actorId: string,
  artistIds: string[],
) {
  const ids = lineupIdentitySelection.parse(artistIds);
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(tx, actorId);
      return readLinkedRecipeIdentities(tx, ids);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Apply only explicitly mapped, sealed additive billings. No identity is inferred or created. */
export function approveRecipeLineup(
  db: PrismaClient,
  input: z.input<typeof lineupDecisionIntent> & { candidateId: string; actorId: string },
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = lineupDecisionIntent.parse(rawIntent);
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const blocked = (reason: string) => ({ status: "blocked" as const, reason });
      const previous = await readRecipeApproval(tx, candidateId);
      if (previous.status !== "missing") {
        return previous.status === "approved" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? {
              status: "approved" as const,
              auditId: previous.auditId,
              publicationId: previous.publicationId,
            }
          : blocked("decisionConflict");
      }
      const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
      if (match.status !== "applicationMatch") return match;
      const { attempt, baseline, checkedAt, observationPreview, festivalSlug, preview } = match;
      const { batch } = observationPreview;
      const prepared = prepareLineupReview(batch, intent.artists);
      if (prepared.status === "blocked") return prepared;
      const { ids } = prepared;

      const identities = await lockLinkedRecipeIdentities(tx, ids);
      const scopedNoChange = match.reviewScope === "scopedLineupNoChange";
      const plan = planLineupReview(
        prepared,
        baseline.lineup,
        identities,
        preview.observations.lineup,
        scopedNoChange
          ? { scope: "scopedLineupNoChange", globalArtists: await readRosterIdentityIndex(tx) }
          : undefined,
      );
      if (plan.status === "blocked") return plan;
      const rosterOnly = intent.artists.filter(({ identitySha256 }) => identitySha256 === null);
      if (
        !scopedNoChange &&
        rosterOnly.length &&
        !hasRosterOnlyIdentityProof(rosterOnly, await readRosterIdentityIndex(tx))
      )
        return blocked("rosterIdentityNotEstablished");
      const { additions, resolved } = plan;
      if (additions.length) {
        const edition = await tx.festivalEdition.findUniqueOrThrow({
          where: { id: attempt.editionId },
          select: { finalLineupFingerprint: true },
        });
        if (finalLineupBlocksAdditions({ ...baseline, ...edition })) {
          return blocked("finalLineupRequiresReview");
        }
      }
      const evidence = {
        candidateId,
        attemptPinId: attempt.id,
        generation: attempt.generation,
        ...batch.context,
        lineup: resolved.batch.observations,
        captures: batch.steps,
        ...(scopedNoChange && {
          reviewScope: "scopedLineupNoChange",
          lineupInterval: match.lineupInterval,
        }),
      };
      const lineupSource = preview.observations.lineup?.evidence;
      if (!lineupSource) return blocked("unsupportedClaims");
      const publication = scopedNoChange
        ? null
        : await publishReviewedLineupAdditions(tx, {
            sourceId: recipeReviewPublicationKey(candidateId),
            editionId: attempt.editionId,
            festivalSlug,
            editionYear: baseline.year,
            artistIds: additions,
            lineupSource,
            evidence,
          });
      return recordRecipeApproval(tx, {
        candidateId,
        actorId,
        checkedAt,
        publicationId: publication?.id ?? null,
        action: lineupApprovalAction,
        metadata: { intent, ...evidence },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

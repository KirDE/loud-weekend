import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { publishReviewedLineupAdditions } from "../../catalog/publication.ts";
import {
  finalLineupBlocksAdditions,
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

const MAX_ROSTER_PROOF_ARTISTS = 10_000;

async function verifyRosterOnlySelections(
  tx: Prisma.TransactionClient,
  entries: readonly { artistId: string; billingText: string }[],
) {
  // A roster-only mapping still needs a unique global owner. Fail closed if
  // the snapshot cannot prove uniqueness within the bounded read.
  const snapshot = await tx.artist.findMany({
    orderBy: { id: "asc" },
    take: MAX_ROSTER_PROOF_ARTISTS + 1,
    select: { id: true, slug: true, name: true, aliases: true, identityState: true },
  });
  if (snapshot.length > MAX_ROSTER_PROOF_ARTISTS) return false;
  const lookup = artistAliasIndex(snapshot);
  const conflicted = new Set(
    snapshot.filter((artist) => artist.identityState === "AMBIGUOUS").map(({ id }) => id),
  );
  return entries.every(({ artistId, billingText }) => {
    const owners = lookup(billingText);
    return !conflicted.has(artistId) && owners.length === 1 && owners[0].id === artistId;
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
      const reader = preview.observations.lineup?.editionProof.valueReader;
      const allowRosterProof = reader?.kind === "html" && Boolean(reader.cardProof);
      const plan = planLineupReview(prepared, baseline.lineup, identities, { allowRosterProof });
      if (plan.status === "blocked") return plan;
      const rosterOnly = intent.artists.filter(({ identitySha256 }) => identitySha256 === null);
      if (rosterOnly.length && !(await verifyRosterOnlySelections(tx, rosterOnly)))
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
      };
      const lineupSource = preview.observations.lineup?.evidence;
      if (!lineupSource) return blocked("unsupportedClaims");
      const publication = await publishReviewedLineupAdditions(tx, {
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

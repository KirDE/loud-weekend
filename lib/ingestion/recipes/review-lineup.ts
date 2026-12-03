import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { z } from "zod";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { publishReviewedLineupAdditions } from "../../catalog/publication.ts";
import {
  previewAnnouncementRoster,
  reconcileRecipeObservations,
} from "../recipe-reconciliation.ts";
import { sha256Text } from "./capture.ts";
import { requireRecipeAdministrator } from "./drafts.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  lineupApprovalAction,
  lineupApprovalIntent,
  lineupIdentitySelection,
  readRecipeApproval,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";

async function readIdentities(tx: Prisma.TransactionClient, ids: string[]) {
  const artists = await tx.artist.findMany({
    where: { id: { in: ids }, identityState: "LINKED" },
    select: {
      id: true,
      slug: true,
      name: true,
      aliases: true,
      identities: {
        orderBy: { provider: "asc" },
        select: { provider: true, externalId: true },
      },
    },
  });
  return artists
    .filter(({ identities }) => identities.length > 0)
    .map((artist) => ({
      id: artist.id,
      slug: artist.slug,
      name: artist.name,
      aliases: artist.aliases,
      identitySha256: sha256Text(
        JSON.stringify([
          artist.id,
          artist.slug,
          artist.name,
          artist.aliases,
          artist.identities.map(({ provider, externalId }) => [provider, externalId]),
        ]),
      ),
    }));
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
      return readIdentities(tx, ids);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Apply only explicitly mapped, sealed additive billings. No identity is inferred or created. */
export function approveRecipeLineup(
  db: PrismaClient,
  input: z.input<typeof lineupApprovalIntent> & { candidateId: string; actorId: string },
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = lineupApprovalIntent.parse(rawIntent);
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
      const { attempt, baseline, checkedAt, observationPreview, festivalSlug } = match;
      const { batch } = observationPreview;
      const announcements = batch.observations.filter((claim) => claim.kind === "artist");
      if (
        announcements.length === 0 ||
        announcements.length !== batch.observations.length ||
        announcements.some(
          ({ assertion, value }) =>
            assertion !== "announced" || value.billingClaim !== "unspecified",
        )
      ) {
        return blocked("unsupportedClaims");
      }
      const billingNames = new Set(announcements.map(({ value }) => value.billingText));
      const selected = new Map(intent.artists.map((entry) => [entry.billingText, entry]));
      const ids = [...new Set(intent.artists.map(({ artistId }) => artistId))];
      if (
        intent.artists.length !== selected.size ||
        ids.length !== selected.size ||
        selected.size !== billingNames.size ||
        [...selected.keys()].some((name) => !billingNames.has(name))
      ) {
        return blocked("intentMismatch");
      }

      // Fence mutable global identities as well as the edition roster locked by preflight.
      await tx.$queryRaw`
      SELECT id FROM "Artist" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE
    `;
      await tx.$queryRaw`
      SELECT id FROM "ArtistIdentity" WHERE "artistId" IN (${Prisma.join(ids)}) ORDER BY id FOR SHARE
    `;
      const identities = await readIdentities(tx, ids);
      const identityById = new Map(identities.map((identity) => [identity.id, identity]));
      const aliases = artistAliasIndex(identities);
      for (const { artistId, artist } of baseline.lineup) {
        if (!identityById.has(artistId)) aliases.add({ ...artist, id: artistId, slug: "" });
      }
      for (const { artistId, billingText, identitySha256 } of selected.values()) {
        if (identityById.get(artistId)?.identitySha256 !== identitySha256) {
          return blocked("artistIdentityChanged");
        }
        const owners = aliases(billingText);
        if (owners.length !== 1 || owners[0].id !== artistId)
          return blocked("artistBillingConflict");
      }

      const resolved = reconcileRecipeObservations({
        ...batch,
        observations: announcements.map((claim) => ({
          ...claim,
          value: {
            ...claim.value,
            identity: {
              status: "resolved",
              artistId: selected.get(claim.value.billingText)!.artistId,
            },
          },
        })),
      });
      if (!resolved.requiredCollectionComplete || resolved.review.length)
        return blocked("unsupportedClaims");
      const existing = baseline.lineup.map(({ artistId }) => artistId);
      if (
        baseline.lineup.some(
          ({ artistId, status }) => status === "CANCELLED" && ids.includes(artistId),
        )
      ) {
        return blocked("cancelledArtist");
      }
      const additions = previewAnnouncementRoster(existing, resolved).slice(existing.length);
      if (additions.length) {
        const edition = await tx.festivalEdition.findUniqueOrThrow({
          where: { id: attempt.editionId },
          select: { finalLineupFingerprint: true },
        });
        if (baseline.completeness === "COMPLETE" || edition.finalLineupFingerprint !== null) {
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
      const publication = await publishReviewedLineupAdditions(tx, {
        sourceId: recipeReviewPublicationKey(candidateId),
        editionId: attempt.editionId,
        festivalSlug,
        editionYear: baseline.year,
        artistIds: additions,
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

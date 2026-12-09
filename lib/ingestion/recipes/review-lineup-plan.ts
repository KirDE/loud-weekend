import type { ArtistIdentityState } from "@prisma/client";
import { z } from "zod";
import { artistAliasIndex, type AliasArtist } from "../../catalog/artist-aliases.ts";
import {
  previewAnnouncementRoster,
  reconcileRecipeObservations,
} from "../recipe-reconciliation.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { reconcileSealedRecipeReview } from "./review-observations.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";
import { MAX_DOCUMENT_URL_LENGTH, MAX_FIELD_VALUES } from "./schema.ts";

type Batch = ReturnType<typeof reconcileSealedRecipeReview>["batch"];
type Selection = { billingText: string; artistId: string; identitySha256: string | null };
type LineupObservation = ReturnType<typeof diagnoseRecipeReplay>["observations"]["lineup"];
export type LineupPlanningBaseline = {
  lineup: Extract<RecipeCatalogueContext, { version: 3 }>["lineup"];
  completeness: RecipeCatalogueContext["completeness"];
  finalLineupFingerprint: string | null;
};
export type LineupPlanningIdentity = AliasArtist & { identitySha256: string };
export type RosterProofArtist = AliasArtist & { identityState?: ArtistIdentityState };
type LineupFinality = Pick<LineupPlanningBaseline, "completeness" | "finalLineupFingerprint">;
export type ScopedLineupReviewPolicy =
  | { scope: "scopedLineupNoChange"; globalArtists: RosterProofArtist[] }
  | {
      scope: "scopedLineupAdditions";
      globalArtists: RosterProofArtist[];
      editionStatus: Extract<RecipeCatalogueContext, { version: 3 }>["status"];
      finality: LineupFinality;
      priorOrder?: unknown;
    };
export const MAX_ROSTER_PROOF_ARTISTS = 10_000;

const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

const rosterOrder = z.array(z.string().min(1).max(128)).min(1).max(MAX_FIELD_VALUES);
export const scopedLineupOrderEvidence = z
  .strictObject({
    version: z.literal(1),
    sourceId: z.string().min(1).max(128),
    editionId: z.string().min(1).max(128),
    sourceUrl: z.string().min(1).max(MAX_DOCUMENT_URL_LENGTH),
    sourceOrder: rosterOrder,
    canonicalOrder: rosterOrder,
  })
  .refine(({ canonicalOrder, sourceOrder }) => {
    const canonical = new Set(canonicalOrder);
    const source = new Set(sourceOrder);
    return (
      canonical.size === canonicalOrder.length &&
      source.size === canonical.size &&
      source.size === sourceOrder.length &&
      sourceOrder.every((id) => canonical.has(id))
    );
  });
type ScopedLineupOrderEvidence = z.infer<typeof scopedLineupOrderEvidence>;

/** Reuse the last source order only while its exact scoped catalogue order still holds. */
function priorScopedLineupOrder(
  prior: unknown,
  { sourceId, editionId, sourceUrl, canonicalOrder }: ScopedLineupOrderEvidence,
) {
  const parsed = scopedLineupOrderEvidence.safeParse(prior);
  if (!parsed.success) return canonicalOrder;
  const stored = parsed.data;
  if (
    stored.sourceId !== sourceId ||
    stored.editionId !== editionId ||
    stored.sourceUrl !== sourceUrl ||
    stored.canonicalOrder.length !== canonicalOrder.length ||
    stored.canonicalOrder.some((id, index) => id !== canonicalOrder[index])
  )
    return canonicalOrder;

  return stored.sourceOrder;
}

/** A roster-only mapping still needs a unique global owner with an observed identity state. */
export function hasRosterOnlyIdentityProof(
  entries: readonly Pick<Selection, "artistId" | "billingText">[],
  artists: RosterProofArtist[],
) {
  if (artists.length > MAX_ROSTER_PROOF_ARTISTS) return false;
  const lookup = artistAliasIndex(artists);
  const states = new Map(artists.map(({ id, identityState }) => [id, identityState]));
  return entries.every(({ artistId, billingText }) => {
    const owners = lookup(billingText);
    const state = states.get(artistId);
    return (
      owners.length === 1 &&
      owners[0].id === artistId &&
      (state === "LINKED" || state === "UNRESOLVED" || state === "RETRYABLE")
    );
  });
}

/** Validate the exact sealed intent before even acquiring locks on selected artists. */
export function prepareLineupReview(batch: Batch, artists: readonly Selection[]) {
  const announcements = batch.observations.filter((claim) => claim.kind === "artist");
  if (
    announcements.length === 0 ||
    announcements.length !== batch.observations.length ||
    announcements.some(
      ({ assertion, value }) => assertion !== "announced" || value.billingClaim !== "unspecified",
    )
  ) {
    return blocked("unsupportedClaims");
  }
  const billingNames = new Set(announcements.map(({ value }) => value.billingText));
  const selected = new Map(artists.map((entry) => [entry.billingText, entry]));
  const ids = [...new Set(artists.map(({ artistId }) => artistId))];
  if (
    artists.length !== selected.size ||
    ids.length !== selected.size ||
    selected.size !== billingNames.size ||
    [...selected.keys()].some((name) => !billingNames.has(name))
  ) {
    return blocked("intentMismatch");
  }

  return { status: "prepared" as const, batch, announcements, selected, ids };
}

/** Shared pure planning step. A plan is not permission to publish. */
export function planLineupReview(
  prepared: Extract<ReturnType<typeof prepareLineupReview>, { status: "prepared" }>,
  lineup: LineupPlanningBaseline["lineup"],
  identities: readonly LineupPlanningIdentity[],
  observation?: LineupObservation,
  policy?: ScopedLineupReviewPolicy,
) {
  const { batch, announcements, selected, ids } = prepared;
  const rosterById = new Map(lineup.map((row) => [row.artistId, row]));
  let scopedLineupOrder: ScopedLineupOrderEvidence | undefined;
  if (policy) {
    if (
      !observation?.interval ||
      observation.editionProof.scope !== "htmlSection" ||
      observation.interval.cardCount !== announcements.length ||
      observation.items.length !== announcements.length ||
      announcements.some(
        ({ value }, index) =>
          observation.items[index].matchIndex !== index ||
          observation.items[index].value !== value.billingText,
      )
    )
      return blocked("unsupportedClaims");

    const roster = lineup
      .filter(({ billing, status }) => billing === "LINEUP" && status === "ANNOUNCED")
      .sort((left, right) => left.position - right.position);
    const observedIds = announcements.map(({ value }) => selected.get(value.billingText)!.artistId);
    const canonicalOrder = roster.map(({ artistId }) => artistId);
    const retainedIds =
      policy.scope === "scopedLineupAdditions"
        ? observedIds.filter((id) => rosterById.has(id))
        : observedIds;
    if (policy.scope === "scopedLineupAdditions") {
      if (retainedIds.some((id) => rosterById.get(id)?.status === "CANCELLED"))
        return blocked("cancelledArtist");
      if (retainedIds.some((id) => rosterById.get(id)?.billing !== "LINEUP"))
        return blocked("artistBillingConflict");
      scopedLineupOrder = {
        version: 1,
        sourceId: batch.context.sourceId,
        editionId: batch.context.editionId,
        sourceUrl: observation.evidence.url,
        sourceOrder: observedIds,
        canonicalOrder,
      };
    }
    const expectedOrder =
      policy.scope === "scopedLineupAdditions" && scopedLineupOrder
        ? priorScopedLineupOrder(policy.priorOrder, scopedLineupOrder)
        : canonicalOrder;
    if (
      expectedOrder.length !== retainedIds.length ||
      new Set(roster.map(({ position }) => position)).size !== roster.length ||
      expectedOrder.some((id, index) => id !== retainedIds[index])
    )
      return blocked(
        policy.scope === "scopedLineupAdditions"
          ? "scopedLineupRosterChanged"
          : "scopedLineupNoChangeRequired",
      );

    if (!hasRosterOnlyIdentityProof([...selected.values()], policy.globalArtists))
      return blocked("rosterIdentityNotEstablished");
  }

  const reader = observation?.editionProof.valueReader;
  const allowRosterProof = !!policy || (reader?.kind === "html" && Boolean(reader.cardProof));
  const identityById = new Map(identities.map((identity) => [identity.id, identity]));
  const aliases = artistAliasIndex([...identities]);
  for (const { artistId, artist } of lineup) {
    if (!identityById.has(artistId)) aliases.add({ ...artist, id: artistId, slug: "" });
  }
  for (const { artistId, billingText, identitySha256 } of selected.values()) {
    if (identitySha256 === null) {
      const row = rosterById.get(artistId);
      if (!allowRosterProof || row?.status !== "ANNOUNCED" || row.billing !== "LINEUP")
        return blocked("rosterIdentityNotEstablished");
    } else if (identityById.get(artistId)?.identitySha256 !== identitySha256) {
      return blocked("artistIdentityChanged");
    }
    const owners = aliases(billingText);
    if (owners.length !== 1 || owners[0].id !== artistId) return blocked("artistBillingConflict");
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
  const existing = lineup.map(({ artistId }) => artistId);
  if (lineup.some(({ artistId, status }) => status === "CANCELLED" && ids.includes(artistId))) {
    return blocked("cancelledArtist");
  }
  const additions = previewAnnouncementRoster(existing, resolved).slice(existing.length);
  if (policy && additions.length) {
    if (policy.scope === "scopedLineupNoChange") return blocked("scopedLineupNoChangeRequired");
    if (policy.editionStatus !== "PARTIAL" && policy.editionStatus !== "CONFIRMED")
      return blocked("scopedLineupEditionNotPublished");
    const linkedIds = new Set(
      policy.globalArtists.flatMap(({ id, identityState }) =>
        identityState === "LINKED" ? [id] : [],
      ),
    );
    if (additions.some((id) => !linkedIds.has(id))) return blocked("rosterIdentityNotEstablished");
    if (finalLineupBlocksAdditions(policy.finality)) return blocked("finalLineupRequiresReview");
    if (!scopedLineupOrder) return blocked("unsupportedClaims");
    return {
      status: "planned" as const,
      additions,
      resolved,
      scopedLineupOrder: {
        ...scopedLineupOrder,
        canonicalOrder: [...scopedLineupOrder.canonicalOrder, ...additions],
      },
    };
  }
  return { status: "planned" as const, additions, resolved };
}

export function finalLineupBlocksAdditions(baseline: LineupFinality) {
  return baseline.completeness === "COMPLETE" || baseline.finalLineupFingerprint !== null;
}

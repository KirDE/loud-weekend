import type { AliasArtist } from "../catalog/artist-aliases.ts";
import type { Festival } from "../domain/festival.ts";
import { migrationDigest } from "./recipe-migration-parity.ts";
import {
  finalLineupBlocksAdditions,
  planLineupReview,
  prepareLineupReview,
  type LineupPlanningBaseline,
  type LineupPlanningIdentity,
} from "./recipes/review-lineup-plan.ts";
import { lineupApprovalIntent } from "./recipes/review-receipt.ts";

export type OfflineReviewedLineup = LineupPlanningBaseline & {
  identities: LineupPlanningIdentity[];
  selection: Parameters<typeof prepareLineupReview>[1];
};

function validateLineupIdentities(pilot: OfflineReviewedLineup, artists: AliasArtist[]) {
  const global = new Map(artists.map((artist) => [artist.id, artist]));
  if (
    global.size !== artists.length ||
    new Set(pilot.identities.map(({ id }) => id)).size !== pilot.identities.length
  )
    throw new Error("Offline lineup pilot requires unique frozen artist IDs");
  for (const { identitySha256: _digest, ...artist } of pilot.identities) {
    const pinned = global.get(artist.id);
    if (!pinned || migrationDigest(artist) !== migrationDigest(pinned))
      throw new Error("Offline lineup pilot must share the same frozen artist identities");
  }
  for (const { artistId, artist } of pilot.lineup) {
    const pinned = global.get(artistId);
    if (
      !pinned ||
      pinned.name !== artist.name ||
      migrationDigest(pinned.aliases) !== migrationDigest(artist.aliases)
    )
      throw new Error("Offline lineup pilot roster identities must match the frozen artist index");
  }
}

export function projectReviewedLineup(
  input: { baseline: Festival; artists: AliasArtist[]; reviewedLineup?: OfflineReviewedLineup },
  batch: Parameters<typeof prepareLineupReview>[0],
  sha256: string,
) {
  const pilot = input.reviewedLineup;
  if (!pilot) return null;
  validateLineupIdentities(pilot, input.artists);
  const roster = pilot.lineup.filter(({ status }) => status === "ANNOUNCED");
  for (const [billing, expected] of [
    ["HEADLINER", input.baseline.headliners],
    ["LINEUP", input.baseline.lineup],
  ] as const) {
    const names = roster
      .filter((entry) => entry.billing === billing)
      .map(({ artist }) => artist.name);
    if (migrationDigest(names) !== migrationDigest(expected))
      throw new Error("Offline lineup pilot must share the same frozen roster");
  }
  if (
    input.baseline.completeness !== pilot.completeness.toLowerCase() ||
    Boolean(input.baseline.finalLineup) !== Boolean(pilot.finalLineupFingerprint)
  ) {
    throw new Error("Offline lineup pilot must share the same completeness and finality");
  }
  const intent = lineupApprovalIntent.parse({
    captureId: sha256,
    manifestSha256: sha256,
    artists: pilot.selection,
  });
  const prepared = prepareLineupReview(batch, intent.artists);
  if (prepared.status === "blocked") return prepared;
  // Match the protected reader: only selected linked identities, not the global search index.
  const selectedIds = new Set(prepared.ids);
  const plan = planLineupReview(
    prepared,
    pilot.lineup,
    pilot.identities.filter(({ id }) => selectedIds.has(id)),
  );
  if (plan.status === "blocked") return plan;
  if (plan.additions.length && finalLineupBlocksAdditions(pilot))
    return { status: "blocked" as const, reason: "finalLineupRequiresReview" };
  return {
    status: plan.additions.length ? ("additions" as const) : ("noChanges" as const),
    additions: plan.additions,
    artistClaims: plan.resolved.batch.observations,
  };
}

/** Apply source billing fences around the existing support-only planner, without changing its live contract. */
export function projectNovarockLineup(
  input: Parameters<typeof projectReviewedLineup>[0],
  batch: Parameters<typeof projectReviewedLineup>[1],
  sha256: string,
  claims:
    readonly { label: string; artistId: string | null; billing: "headliner" | "support" }[] | null,
) {
  const pilot = input.reviewedLineup;
  if (!pilot) return null;
  if (!claims || batch.steps.some(({ required, outcome }) => required && outcome !== "collected"))
    return { status: "blocked" as const, reason: "requiredBillingEvidenceMissing" };
  const roles = new Map(claims.map(({ artistId, billing }) => [artistId, billing]));
  if (roles.has(null) || roles.size !== claims.length)
    return { status: "blocked" as const, reason: "globalIdentityUnproven" };
  const selectedIds = new Map(
    pilot.selection.map(({ billingText, artistId }) => [billingText, artistId]),
  );
  if (claims.some(({ label, artistId }) => selectedIds.get(label) !== artistId))
    return { status: "blocked" as const, reason: "globalIdentitySelectionMismatch" };

  const plan = projectReviewedLineup(input, batch, sha256);
  if (!plan || plan.status === "blocked") return plan;
  if (
    pilot.lineup.some(({ artistId, billing, status }) => {
      const role = roles.get(artistId);
      return status === "ANNOUNCED" && role && (role === "headliner") !== (billing === "HEADLINER");
    })
  )
    return { status: "blocked" as const, reason: "reviewedBillingConflict" };
  // The actual reviewed publisher appends LINEUP rows only. Never reinterpret a new headliner.
  if (plan.additions.some((artistId) => roles.get(artistId) !== "support"))
    return { status: "blocked" as const, reason: "headlinerPublicationUnsupported" };
  return plan;
}

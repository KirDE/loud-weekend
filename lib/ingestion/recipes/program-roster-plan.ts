import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { canCreateReviewedLineupNames } from "../../catalog/publication.ts";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { planProgramCandidate } from "./program-candidate-plan.ts";
import { finalLineupBlocksAdditions, MAX_ROSTER_PROOF_ARTISTS } from "./review-lineup-plan.ts";

type Plan = Extract<Awaited<ReturnType<typeof planProgramCandidate>>, { status: "planned" }>;
type Baseline = Extract<RecipeCatalogueContext, { version: 4 | 5 }>;
type RosterCredit = { id: string; name: string } | { id: null; name: string; ownerCount: 0 };
const groups = [
  { field: "headliners", billing: "HEADLINER", kind: "headliner_added" },
  { field: "lineup", billing: "LINEUP", kind: "artist_added" },
] as const;

/** Derive ordered append-only groups from the entire approved roster and current canonical owners. */
export async function planProgramRosterAdditions(
  tx: Prisma.TransactionClient,
  baseline: Baseline,
  { result, artists, announcementDecision, creationEvidence, reviewedCredits }: Plan,
) {
  const { candidate, changes } = result;
  const { headliners, lineup } = candidate;
  const partial = announcementDecision === "rosterAdditions";
  if (announcementDecision && !partial) return null;
  const reviewedGroups = partial ? groups.slice(1) : groups;
  if (
    result.publishable ||
    candidate.warnings.length ||
    (partial ? headliners !== undefined : !headliners) ||
    !lineup ||
    candidate.artistListMode !== "additive" ||
    candidate.lineupScope !== "announcement" ||
    (!partial && candidate.status !== baseline.status.toLowerCase()) ||
    candidate.observedEditionYears.length !== 1 ||
    candidate.observedEditionYears[0] !== baseline.year ||
    (!partial &&
      (candidate.startDate !== baseline.startDate || candidate.endDate !== baseline.endDate)) ||
    baseline.status === "TBA" ||
    (reviewedCredits &&
      ((baseline.startDate === null) !== (baseline.endDate === null) ||
        editionDateProblem(baseline.year, baseline.startDate, baseline.endDate))) ||
    artists.length > MAX_ROSTER_PROOF_ARTISTS ||
    !changes.length ||
    changes.some(
      ({ field, kind, reviewRequired }) =>
        (reviewRequired && !reviewedCredits) ||
        !reviewedGroups.some((group) => group.field === field && group.kind === kind),
    )
  )
    return null;

  const owners = artistAliasIndex(artists, { orthography: true });
  const identity = new Map(artists.map((artist) => [artist.id, artist]));
  const pending = lineup.filter((name) => owners(name).length === 0);
  if (
    pending.length &&
    (!partial ||
      !creationEvidence ||
      artists.length + pending.length > MAX_ROSTER_PROOF_ARTISTS ||
      !canCreateReviewedLineupNames(pending, artists) ||
      !isDeepStrictEqual(
        creationEvidence.credits.map(({ name }) => name).filter((name) => pending.includes(name)),
        pending,
      ))
  )
    return null;
  const resolve = (label: string): RosterCredit | null => {
    const found = owners(label);
    if (!found.length && pending.includes(label))
      return { id: null, name: label, ownerCount: 0 as const };
    const artist = found.length === 1 ? identity.get(found[0].id) : undefined;
    return artist && ["LINKED", "UNRESOLVED", "RETRYABLE"].includes(artist.identityState)
      ? { id: artist.id, name: artist.name }
      : null;
  };
  const labels = { headliners: headliners ?? [], lineup };
  const existing = new Set(baseline.lineup.map(({ artistId }) => artistId));
  const seen = new Set<string>();
  const additions = [];
  for (const { field, billing } of reviewedGroups) {
    const observed = labels[field].map(resolve);
    if (observed.some((artist) => artist === null)) return null;
    const roster = observed.filter((artist) => artist !== null);
    for (const { id } of roster) {
      if (id === null) continue;
      if (seen.has(id)) return null;
      seen.add(id);
    }
    const orderedCurrent = baseline.lineup
      .filter((entry) => entry.billing === billing && entry.status === "ANNOUNCED")
      .map(({ artistId }) => artistId);
    if (
      !partial &&
      !isDeepStrictEqual(
        roster.filter(({ id }) => id !== null && existing.has(id)).map(({ id }) => id),
        orderedCurrent,
      )
    )
      return null;

    const added = roster.filter(({ id }) => id === null || !existing.has(id));
    const expected = changes
      .filter((change) => change.field === field)
      .map(({ after }) => after && resolve(after));
    if (!isDeepStrictEqual(added, expected)) return null;
    const evidence = candidate.evidence.find((item) => item.field === field);
    if (
      evidence?.adapter !== "recipe-program" ||
      (!partial &&
        (evidence.sourceUrl !== result.sourceUrl || evidence.observedAt !== result.fetchedAt)) ||
      !evidence.contentHash ||
      !evidence.excerpt
    )
      return null;
    if (added.length)
      additions.push({
        field,
        artists: added,
        ...(reviewedCredits && { reviewedCredits }),
        ...(pending.length && creationEvidence && { creationEvidence }),
        evidence: {
          field,
          adapter: evidence.adapter,
          sourceUrl: evidence.sourceUrl,
          observedAt: evidence.observedAt,
          contentHash: evidence.contentHash,
          excerpt: evidence.excerpt,
        },
      });
  }
  if (!additions.length) return null;
  const finality = await tx.festivalEdition.findUnique({
    where: { id: baseline.editionId, recordState: "CURRENT", year: baseline.year },
    select: { completeness: true, finalLineupFingerprint: true },
  });
  if (!finality || finalLineupBlocksAdditions(finality)) return null;
  const fresher = await tx.editionProvenance.findFirst({
    where: {
      editionId: baseline.editionId,
      field: { in: additions.map(({ field }) => field) },
      checkedAt: { gt: new Date(partial ? additions[0].evidence.observedAt : result.fetchedAt) },
    },
    select: { id: true },
  });
  return fresher ? null : additions;
}

import { editionDateProblem } from "../domain/edition-dates.ts";
import {
  artistAliasIndex,
  canonicalArtistNames,
  type AliasArtist,
} from "../catalog/artist-aliases.ts";
import { maySpellOneAct } from "../catalog/artist-near-names.ts";
import { artistOrthographyKey } from "../catalog/artist-orthography.ts";
import { passSoldOut, type Festival } from "../domain/festival.ts";
import type { FestivalCandidate, FestivalChange, IngestionResult } from "./types.ts";
import { INGESTION_SCHEMA_VERSION } from "./types.ts";
import { diffFestival } from "./diff.ts";
import { soldOutReview } from "./recipe-program/sold-out-notice.ts";

export const PROVIDER_REVIEW_WARNING =
  "Agent review required before lineup-triggered provider activity";
const BILLING_REVIEW = "Billing changes require reviewed reclassification";
export const APPROVED_SCOPE_REVIEW = "The approved source scope requires review of changes";

const isRemoval = ({ kind }: FestivalChange) =>
  kind === "artist_removed" || kind === "headliner_removed";

/**
 * Publish the other changes of a check first. The next check reports the missing acts again, then alone.
 * A missing act that a new one may respell must not wait, and a page without most of the bill proves nothing.
 */
function withoutWaitingRemovals(changes: FestivalChange[], current: Festival) {
  const removed = changes.filter(isRemoval);
  const others = changes.filter((change) => !isRemoval(change));
  const together =
    !others.length ||
    others.some(({ reviewRequired }) => reviewRequired) ||
    removed.length * 2 > current.headliners.length + current.lineup.length ||
    removed.some(({ before = "" }) =>
      others.some(
        ({ kind, after = "" }) =>
          (kind === "artist_added" || kind === "headliner_added") && maySpellOneAct(before, after),
      ),
    );
  return together ? changes : others;
}

export function evaluateCandidate(
  current: Festival,
  candidate: FestivalCandidate,
  artists: AliasArtist[] = [],
): IngestionResult {
  const observedCandidate = candidate;
  if (artists.length) {
    // Match the publisher's formatting-only artist lookup.
    const options = { orthography: true };
    const before = canonicalArtistNames(
      [...current.headliners, ...current.lineup],
      artists,
      options,
    );
    const after = canonicalArtistNames(
      [...(candidate.headliners ?? []), ...(candidate.lineup ?? [])],
      artists,
      options,
    );
    // Normalize identity names, retaining the original source evidence unchanged.
    if (before.warnings.length || after.warnings.length) {
      candidate = {
        ...candidate,
        warnings: [...candidate.warnings, ...before.warnings, ...after.warnings],
      };
    } else {
      current = {
        ...current,
        headliners: before.names.slice(0, current.headliners.length),
        lineup: before.names.slice(current.headliners.length),
      };
      candidate = {
        ...candidate,
        headliners: candidate.headliners && after.names.slice(0, candidate.headliners.length),
        lineup: candidate.lineup && after.names.slice(candidate.headliners?.length ?? 0),
      };
    }
  }
  let changes = diffFestival(current, candidate);
  const reviewReasons = new Set(candidate.warnings);
  const additions = changes.filter(
    ({ kind }) => kind === "artist_added" || kind === "headliner_added",
  );
  if (additions.length || candidate.headliners?.length) {
    const lookup = artistAliasIndex(artists, { orthography: true });
    const billingKey = (name: string) => {
      const owners = lookup(name);
      return owners.length === 1
        ? `id:${owners[0].id}`
        : `name:${artistOrthographyKey(name.normalize("NFC"))}`;
    };
    const headliners = new Set(
      [...current.headliners, ...(candidate.headliners ?? [])].map(billingKey),
    );
    const lineup = new Set([...current.lineup, ...(candidate.lineup ?? [])].map(billingKey));
    for (const change of additions) {
      const opposite = change.kind === "headliner_added" ? lineup : headliners;
      if (!change.after || !opposite.has(billingKey(change.after))) continue;
      change.reviewRequired = true;
      change.reason = BILLING_REVIEW;
    }
    // An unranked announcement may repeat a headliner; one that ranks its acts may not contradict the bill.
    if (candidate.headliners?.length && !headliners.isDisjointFrom(lineup))
      reviewReasons.add(BILLING_REVIEW);
  }
  if (candidate.festivalSlug !== current.slug)
    reviewReasons.add("Candidate slug does not match the current festival");
  const catalogueYear =
    current.editionYear ?? (current.startDate ? Number(current.startDate.slice(0, 4)) : undefined);
  if (changes.some(({ field }) => field === "startDate" || field === "endDate")) {
    const problem = editionDateProblem(
      catalogueYear,
      candidate.startDate ?? current.startDate,
      candidate.endDate ?? current.endDate,
    );
    if (problem) reviewReasons.add(problem);
  }
  const mismatchedYears = catalogueYear
    ? candidate.observedEditionYears.filter((year) => year !== catalogueYear)
    : [];
  if (mismatchedYears.length)
    reviewReasons.add(
      `Candidate edition ${mismatchedYears.join(", ")} does not match catalogue edition ${catalogueYear}`,
    );
  const hasObservedActs = Boolean(candidate.lineup?.length || candidate.headliners?.length);
  if (hasObservedActs && !catalogueYear)
    reviewReasons.add("Catalogue edition year is unknown; lineup requires review");
  if (hasObservedActs && candidate.observedEditionYears.length !== 1)
    reviewReasons.add("Lineup edition could not be verified against the catalogue year");
  if (candidate.lineup && candidate.lineup.length === 0 && current.lineup.length > 0)
    reviewReasons.add("A non-empty lineup cannot be replaced by an empty lineup");
  if ([...reviewReasons].every((reason) => reason === PROVIDER_REVIEW_WARNING))
    changes = withoutWaitingRemovals(changes, current);
  // Other changes are published first. The next check finds none of them and asks for the review.
  const contradictions: string[] = [];
  if (candidate.soldOutNotice && !changes.length && !passSoldOut(current.ticketStatus))
    contradictions.push(soldOutReview(candidate.soldOutNotice));
  contradictions.forEach((reason) => reviewReasons.add(reason));
  changes
    .filter((change) => change.reviewRequired)
    .forEach((change) => reviewReasons.add(change.reason || `${change.kind} requires review`));

  // Keep the source billing intact, but omit absent fields just as JSON persistence does.
  const publicationCandidate = artists.length
    ? { ...candidate, headliners: observedCandidate.headliners, lineup: observedCandidate.lineup }
    : { ...candidate };
  // Some programs hand over only a check with a warning.
  if (contradictions.length)
    publicationCandidate.warnings = [...candidate.warnings, ...contradictions];
  if (artists.length) {
    if (publicationCandidate.headliners === undefined) delete publicationCandidate.headliners;
    if (publicationCandidate.lineup === undefined) delete publicationCandidate.lineup;
  }
  return {
    schemaVersion: INGESTION_SCHEMA_VERSION,
    festivalSlug: current.slug,
    sourceUrl: candidate.sourceUrl,
    fetchedAt: candidate.fetchedAt,
    changes,
    candidate: publicationCandidate,
    publishable: changes.length > 0 && reviewReasons.size === 0,
    reviewReasons: [...reviewReasons],
  };
}

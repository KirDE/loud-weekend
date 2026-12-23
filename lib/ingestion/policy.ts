import { NUMMIROCK_REVIEW, NUMMIROCK_SLUG } from "./adapters/nummirock.ts";
import { TUSKA_SLUG } from "./adapters/tuska.ts";
import { RELOAD_REVIEW, RELOAD_SLUG } from "./adapters/reload.ts";
import { editionDateProblem } from "../domain/edition-dates.ts";
import {
  artistAliasIndex,
  canonicalArtistNames,
  type AliasArtist,
} from "../catalog/artist-aliases.ts";
import { artistOrthographyKey } from "../catalog/artist-orthography.ts";
import { isDownloadAnnouncement } from "./adapters/download.ts";
import { ROSKILDE_HOME, ROSKILDE_REVIEW } from "./adapters/roskilde.ts";
import { ROADBURN_ARTIST_REVIEW } from "./adapters/roadburn.ts";
import { ALPEN_ARTIST_REVIEW } from "./adapters/alpen-flair.ts";
import { isCopenhellCurrentSource, COPENHELL_REVIEW } from "./adapters/copenhell-current.ts";
import { LEYENDAS_ARTIST_REVIEW, LEYENDAS_ORIGIN } from "./adapters/leyendas.ts";
import { isIdaysAnnouncement } from "./adapters/idays.ts";
import { MYSTIC_ARTIST_REVIEW } from "./adapters/mystic.ts";
import { isGraspopAnnouncement } from "./adapters/graspop.ts";
import type { Festival } from "../domain/festival.ts";
import type { FestivalCandidate, IngestionResult } from "./types.ts";
import { INGESTION_SCHEMA_VERSION } from "./types.ts";
import { diffFestival } from "./diff.ts";

export const PROVIDER_REVIEW_WARNING =
  "Agent review required before lineup-triggered provider activity";
export const APPROVED_SCOPE_REVIEW = "The approved source scope requires review of changes";

export function evaluateCandidate(
  current: Festival,
  candidate: FestivalCandidate,
  artists: AliasArtist[] = [],
  entryEvidenceUrl: string | null = candidate.sourceUrl,
): IngestionResult {
  const observedCandidate = candidate;
  if (artists.length) {
    // Match the publisher's formatting-only artist lookup for these sources.
    const options = {
      orthography:
        current.slug === candidate.festivalSlug &&
        (current.slug === RELOAD_SLUG || current.slug === TUSKA_SLUG),
    };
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
  // An incomplete I-Days announcement cannot downgrade a verified full bill.
  if (
    candidate.festivalSlug === "idays" &&
    candidate.artistListMode === "additive" &&
    candidate.status === "partial" &&
    current.status === "confirmed"
  )
    candidate = { ...candidate, status: undefined };
  // Additive first-wave pages do not redefine independently reviewed billing.
  // Scope each reconciliation to its own registered source and edition.
  const rockstadtAnnouncement =
    current.slug === "rockstadt" &&
    candidate.festivalSlug === current.slug &&
    candidate.sourceUrl ===
      "https://bilete.rockstadtextremefest.ro/bilete-rockstadt-fest-2027-129242/" &&
    current.editionYear === 2027 &&
    candidate.observedEditionYears.length === 1 &&
    candidate.observedEditionYears[0] === 2027 &&
    candidate.artistListMode === "additive" &&
    candidate.evidence.some((item) => item.field === "lineup");
  const rockharzGrid =
    current.slug === "rockharz" &&
    candidate.festivalSlug === current.slug &&
    candidate.sourceUrl === "https://www.rockharz-festival.com/bands" &&
    current.editionYear === 2027 &&
    candidate.observedEditionYears.length === 1 &&
    candidate.observedEditionYears[0] === 2027 &&
    candidate.artistListMode === "additive" &&
    candidate.evidence.some((e) => e.field === "lineup");
  const reviewedNames = new Set(
    [...current.headliners, ...current.lineup].map((name) => name.toLocaleLowerCase()),
  );
  const reviewedHeadliners = new Set(current.headliners.map((name) => name.toLocaleLowerCase()));
  const reconcileBilling = rockstadtAnnouncement || rockharzGrid;
  const warnings = candidate.warnings.filter(
    (warning) =>
      !(
        candidate.lineup?.every((name) => reviewedNames.has(name.toLocaleLowerCase())) &&
        ((rockstadtAnnouncement && warning === PROVIDER_REVIEW_WARNING) ||
          (rockharzGrid &&
            warning.startsWith(
              "New Rockharz captions are provisional and require independent artist review:",
            )))
      ),
  );
  const effective = reconcileBilling
    ? {
        ...candidate,
        ...(rockstadtAnnouncement && current.status === "confirmed"
          ? { status: current.status }
          : {}),
        lineup: candidate.lineup?.filter(
          (name) => !reviewedHeadliners.has(name.toLocaleLowerCase()),
        ),
        warnings,
      }
    : candidate;
  const changes = diffFestival(current, effective);
  const unchangedMystic =
    current.slug === "mystic" &&
    candidate.festivalSlug === current.slug &&
    candidate.sourceUrl === "https://www.mysticfestival.pl/" &&
    candidate.lineupScope === "announcement" &&
    candidate.headliners === undefined &&
    candidate.observedEditionYears.length === 1 &&
    candidate.observedEditionYears[0] === current.editionYear &&
    candidate.evidence.some((e) => e.field === "lineup") &&
    !changes.some((change) => ["lineup", "headliners"].includes(change.field));
  const unchangedLeyendas =
    candidate.festivalSlug === "leyendas-del-rock" &&
    current.slug === candidate.festivalSlug &&
    candidate.sourceUrl === LEYENDAS_ORIGIN + "/" &&
    candidate.artistListMode === "additive" &&
    candidate.lineupScope === "announcement" &&
    candidate.observedEditionYears.length === 1 &&
    candidate.observedEditionYears[0] === current.editionYear &&
    !changes.some((change) => ["lineup", "headliners"].includes(change.field));
  // Nova Rock's provider gate protects actual artist/billing changes, not
  // unchanged verified cards or independent ticket metadata refreshes.
  const unchangedNovaLineup =
    candidate.festivalSlug === "nova-rock" &&
    !changes.some((change) => ["lineup", "headliners"].includes(change.field));
  const unchangedRoadburn =
    candidate.festivalSlug === "roadburn" &&
    !changes.some((change) => ["lineup", "headliners"].includes(change.field));
  const unchangedCopenhell =
    candidate.festivalSlug === "copenhell" &&
    current.slug === candidate.festivalSlug &&
    current.editionYear === candidate.observedEditionYears[0] &&
    candidate.observedEditionYears.length === 1 &&
    isCopenhellCurrentSource({
      festivalSlug: candidate.festivalSlug,
      url: candidate.sourceUrl,
      editionYear: current.editionYear,
      strategies: ["official_markup"],
      enabled: true,
      refreshPolicy: "weekly",
    }) &&
    !changes.some((change) => ["lineup", "headliners"].includes(change.field));
  const unchangedRoskilde =
    current.slug === "roskilde" &&
    candidate.festivalSlug === current.slug &&
    candidate.sourceUrl === ROSKILDE_HOME &&
    candidate.observedEditionYears.length === 1 &&
    candidate.observedEditionYears[0] === current.editionYear &&
    candidate.artistListMode === "additive" &&
    !changes.some((c) => ["lineup", "headliners"].includes(c.field));
  const reviewReasons = new Set(
    warnings.filter(
      (warning) =>
        !(unchangedRoskilde && warning === ROSKILDE_REVIEW) &&
        !(unchangedMystic && warning === MYSTIC_ARTIST_REVIEW) &&
        !(unchangedRoadburn && warning === ROADBURN_ARTIST_REVIEW) &&
        !(
          candidate.festivalSlug === "alpen-flair" &&
          !changes.some((change) => ["lineup", "headliners"].includes(change.field)) &&
          warning === ALPEN_ARTIST_REVIEW
        ) &&
        !(unchangedCopenhell && warning === COPENHELL_REVIEW) &&
        !(unchangedLeyendas && warning === LEYENDAS_ARTIST_REVIEW) &&
        !(unchangedNovaLineup && warning === PROVIDER_REVIEW_WARNING),
    ),
  );
  // Ranked Tuska day bills distinguish support from headliners. The generic
  // announcement diff omits repeated headliners for unranked announcements.
  if (
    current.slug === TUSKA_SLUG &&
    candidate.festivalSlug === current.slug &&
    candidate.lineupScope === "announcement" &&
    candidate.headliners?.length &&
    candidate.lineup?.some((name) => reviewedHeadliners.has(name.toLocaleLowerCase()))
  )
    reviewReasons.add("Billing changes require reviewed reclassification");
  if (candidate.festivalSlug === RELOAD_SLUG && changes.length) reviewReasons.add(RELOAD_REVIEW);
  if (candidate.festivalSlug === NUMMIROCK_SLUG && changes.length)
    reviewReasons.add(NUMMIROCK_REVIEW);
  const billingAdditions = changes.filter(
    ({ kind }) => kind === "artist_added" || kind === "headliner_added",
  );
  if (
    current.slug === "pinkpop" &&
    candidate.festivalSlug === current.slug &&
    candidate.lineupScope === "announcement" &&
    candidate.headliners === undefined &&
    billingAdditions.length
  )
    reviewReasons.add("New artists in an unranked Pinkpop announcement require protected review");
  if (billingAdditions.length) {
    const lookup = artistAliasIndex(artists, { orthography: true });
    const billingKey = (name: string) => {
      const owners = lookup(name);
      return owners.length === 1
        ? `id:${owners[0].id}`
        : `name:${artistOrthographyKey(name.normalize("NFC"))}`;
    };
    const billings = {
      headliners: new Set(current.headliners.map(billingKey)),
      lineup: new Set(current.lineup.map(billingKey)),
    };
    // Use the actual additions: a repeated headliner in an unranked
    // announcement was already excluded by the diff, not reclassified.
    for (const change of billingAdditions) {
      const { kind, after } = change;
      if (!after) continue;
      const identity = billingKey(after);
      const billing = kind === "headliner_added" ? "headliners" : "lineup";
      const opposite = billing === "headliners" ? "lineup" : "headliners";
      if (billings[opposite].has(identity) && !change.reviewRequired) {
        change.reviewRequired = true;
        change.reason = "Billing changes require reviewed reclassification";
      }
      billings[billing].add(identity);
    }
  }
  if (
    current.slug === "full-rewind" &&
    changes.some((change) => ["lineup", "headliners"].includes(change.field))
  )
    reviewReasons.add(
      "Full Rewind artist changes require official-card review; provider refresh is explicit only",
    );
  // Dynamo/Tons of Rock/Heavy Week-End retain their separate provider policy.
  if (
    [
      "dynamo-metal-fest",
      "tons-of-rock",
      "heavy-weekend",
      "barcelona-rock-fest",
      "hellfest",
    ].includes(current.slug) &&
    changes.some((change) => change.kind === "artist_added" || change.kind === "headliner_added")
  )
    reviewReasons.add(PROVIDER_REVIEW_WARNING);
  if (
    current.slug === "rock-imperium" &&
    candidate.festivalSlug === current.slug &&
    candidate.artistListMode === "additive" &&
    changes.some((change) => change.kind === "artist_added" || change.kind === "headliner_added")
  )
    reviewReasons.add("Rock Imperium lineup announcement requires protected review");
  if (
    current.slug === "motocultor" &&
    candidate.festivalSlug === current.slug &&
    candidate.artistListMode === "additive" &&
    changes.some((change) => change.kind === "artist_added" || change.kind === "headliner_added")
  )
    reviewReasons.add("Motocultor dated lineup additions require protected review");
  // Verified official RFP announcements may use normal publication/playlist
  // processing. A successful parse alone is not enough: keep provenance,
  // edition, additive semantics and ambiguous billing checks.
  if (
    current.slug === "rock-for-people" &&
    changes.some((change) => change.kind === "artist_added" || change.kind === "headliner_added")
  ) {
    const official =
      candidate.sourceUrl === "https://rockforpeople.cz/" &&
      candidate.festivalSlug === current.slug &&
      candidate.artistListMode === "additive" &&
      candidate.lineupScope === "announcement" &&
      candidate.observedEditionYears.length === 1 &&
      candidate.observedEditionYears[0] === current.editionYear &&
      changes
        .filter((change) => ["lineup", "headliners"].includes(change.field))
        .every(
          (change) =>
            ["artist_added", "headliner_added"].includes(change.kind) &&
            candidate.evidence.some(
              (e) => e.field === change.field && e.sourceUrl === entryEvidenceUrl,
            ),
        );
    if (!official)
      reviewReasons.add(
        "Rock for People additions require verified current official announcement evidence",
      );
    const supports = new Set(
      [...current.lineup, ...(candidate.lineup ?? [])].map((name) => name.toLocaleLowerCase()),
    );
    if (
      [...current.headliners, ...(candidate.headliners ?? [])].some((name) =>
        supports.has(name.toLocaleLowerCase()),
      )
    )
      reviewReasons.add("Rock for People billing changes require reviewed reclassification");
  }
  if (
    candidate.festivalSlug === "impericon" &&
    candidate.sourceUrl === "https://www.impericon.com/pages/festival" &&
    candidate.headliners?.some((name) =>
      current.lineup.some((old) => old.toLowerCase() === name.toLowerCase()),
    )
  )
    reviewReasons.add("Impericon billing promotion requires reviewed reclassification");
  if (
    candidate.festivalSlug === "graspop" &&
    changes.some((change) => ["lineup", "headliners"].includes(change.field))
  ) {
    if (
      !isGraspopAnnouncement(
        candidate,
        current.editionYear ?? Number(current.startDate?.slice(0, 4)),
      )
    )
      reviewReasons.add(
        "Graspop additions require verified current official announcement evidence",
      );
    if (
      candidate.headliners?.some((name) =>
        current.lineup.some((old) => old.toLowerCase() === name.toLowerCase()),
      ) ||
      candidate.lineup?.some((name) =>
        [...current.headliners, ...(candidate.headliners ?? [])].some(
          (old) => old.toLowerCase() === name.toLowerCase(),
        ),
      )
    )
      reviewReasons.add("Graspop billing changes require reviewed reclassification");
  }
  if (candidate.festivalSlug === "download") {
    const verified = isDownloadAnnouncement(candidate, current.editionYear);
    if (changes.some((c) => ["lineup", "headliners"].includes(c.field)) && !verified)
      reviewReasons.add("Download additions require verified official announcement evidence");
    if (verified && current.completeness === "tba")
      changes.push({
        kind: "completeness_changed",
        field: "completeness",
        before: "tba",
        after: "partial",
        reviewRequired: false,
      });
    const support = new Set(
      [...current.lineup, ...(candidate.lineup ?? [])].map((name) => name.toLocaleLowerCase()),
    );
    if (
      [...current.headliners, ...(candidate.headliners ?? [])].some((name) =>
        support.has(name.toLocaleLowerCase()),
      )
    )
      reviewReasons.add("Download billing changes require reviewed reclassification");
  }
  if (candidate.festivalSlug !== current.slug)
    reviewReasons.add("Candidate slug does not match the current festival");
  if (
    candidate.festivalSlug === "idays" &&
    changes.some((change) => ["lineup", "headliners"].includes(change.field))
  ) {
    if (!isIdaysAnnouncement(candidate, current.editionYear))
      reviewReasons.add("I-Days additions require verified official edition evidence");
    const names = (values: string[] = []) =>
      new Set(values.map((name) => name.toLocaleLowerCase()));
    const heads = names([...current.headliners, ...(candidate.headliners ?? [])]);
    const support = names([...current.lineup, ...(candidate.lineup ?? [])]);
    if ([...heads].some((name) => support.has(name)))
      reviewReasons.add("I-Days billing changes require reviewed reclassification");
  }
  const catalogueYear =
    current.editionYear ?? (current.startDate ? Number(current.startDate.slice(0, 4)) : undefined);
  if (changes.some(({ field }) => field === "startDate" || field === "endDate")) {
    const problem = editionDateProblem(
      catalogueYear,
      effective.startDate ?? current.startDate,
      effective.endDate ?? current.endDate,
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
  changes
    .filter((change) => change.reviewRequired)
    .forEach((change) => reviewReasons.add(change.reason || `${change.kind} requires review`));

  // Keep the source billing intact, but omit absent fields just as JSON persistence does.
  const publicationCandidate = artists.length
    ? { ...effective, headliners: observedCandidate.headliners, lineup: observedCandidate.lineup }
    : effective;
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

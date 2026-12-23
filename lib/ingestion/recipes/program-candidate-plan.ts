import type { Prisma } from "@prisma/client";
import { artistAliasIndex, type AliasArtist } from "../../catalog/artist-aliases.ts";
import type { Festival } from "../../domain/festival.ts";
import { notificationEventsForChanges } from "../notification-events.ts";
import { APPROVED_SCOPE_REVIEW, evaluateCandidate, PROVIDER_REVIEW_WARNING } from "../policy.ts";
import { campingReview } from "../camping-candidate.ts";
import { campingSourceHost } from "../../catalog/camping-facts.ts";
import {
  matchesDatedAnnouncement,
  matchesProgramAnnouncementInterval,
  type ArtistCreationEvidence,
  type ProgramAnnouncementInterval,
} from "../recipe-program/stored-verification.ts";
import type { FestivalCandidate, IngestionResult } from "../types.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { lockRecipeReviewInput } from "./review-preflight.ts";

type Baseline = Extract<RecipeCatalogueContext, { version: 4 | 5 }>;
type CandidatePolicy =
  | boolean
  | "datedAnnouncement"
  | { sourceCredits: string[] }
  | {
      announcementInterval: ProgramAnnouncementInterval | null;
      creationEvidence?: ArtistCreationEvidence;
    };
type AnnouncementDecision = "unchanged" | "rosterAdditions" | "ordinaryAdmission" | "held";
const lower = <Status extends string>(value: Status) => value.toLowerCase() as Lowercase<Status>;

/** Bind the reviewed spellings to live owners, including credits already on the bill. */
function resolveAnnouncementCredits(
  result: IngestionResult,
  sourceCredits: string[],
  artists: AliasArtist[],
) {
  const { candidate, changes, reviewReasons } = result;
  const { lineup } = candidate;
  if (
    !lineup?.length ||
    lineup.length !== sourceCredits.length ||
    candidate.warnings.length ||
    candidate.status !== "partial" ||
    candidate.startDate !== undefined ||
    candidate.endDate !== undefined ||
    candidate.headliners !== undefined ||
    candidate.ticketStatus !== undefined ||
    candidate.ticketSupplement !== undefined ||
    candidate.artistListMode !== "additive" ||
    candidate.lineupScope !== "announcement" ||
    changes.some(({ field, kind }) => field !== "lineup" || kind !== "artist_added") ||
    reviewReasons.some(
      (reason) => !changes.some((change) => change.reviewRequired && change.reason === reason),
    )
  )
    return;
  const owners = artistAliasIndex(artists, { orthography: true });
  const seen = new Set<string>();
  const credits = [];
  for (const [index, label] of lineup.entries()) {
    const raw = sourceCredits[index];
    const resolved = owners(label);
    if (resolved.length !== 1 || seen.has(resolved[0].id)) return;
    const [{ id, name }] = resolved;
    if (raw !== label && (name !== label || owners(raw).some((artist) => artist.id !== id))) return;
    seen.add(id);
    credits.push({ raw, label, id, name });
  }
  return credits;
}

async function decidePartialAnnouncement(
  tx: Prisma.TransactionClient,
  baseline: Baseline,
  result: IngestionResult,
  interval: ProgramAnnouncementInterval | null,
): Promise<AnnouncementDecision> {
  const { candidate, changes } = result;
  const { evidence, fetchedAt, sourceUrl, observedEditionYears } = candidate;
  if (
    !matchesProgramAnnouncementInterval(baseline, interval) ||
    candidate.warnings.length ||
    candidate.artistListMode !== "additive" ||
    candidate.lineupScope !== "announcement" ||
    candidate.status !== "partial" ||
    candidate.headliners !== undefined ||
    candidate.startDate !== undefined ||
    candidate.endDate !== undefined ||
    !candidate.lineup?.length ||
    observedEditionYears.length !== 1 ||
    observedEditionYears[0] !== baseline.year ||
    (candidate.ticketStatus !== "available" && candidate.ticketStatus !== "sold_out") ||
    candidate.ticketsUrl !== sourceUrl ||
    evidence.length !== 4 ||
    changes.some(({ reviewRequired }) => reviewRequired)
  )
    return "held";
  const [roster, status, link, stock] = ["lineup", "status", "ticketsUrl", "ticketStatus"].map(
    (field) => evidence.find((item) => item.field === field),
  );
  if (
    !roster ||
    !status ||
    !link ||
    !stock ||
    evidence.some(
      (item) => item.adapter !== "recipe-program" || !item.contentHash || !item.excerpt,
    ) ||
    roster.sourceUrl === sourceUrl ||
    roster.observedAt < fetchedAt ||
    status.sourceUrl !== roster.sourceUrl ||
    status.observedAt !== roster.observedAt ||
    status.contentHash !== roster.contentHash ||
    link.sourceUrl !== sourceUrl ||
    stock.sourceUrl !== sourceUrl ||
    link.observedAt !== fetchedAt ||
    stock.observedAt !== fetchedAt ||
    stock.contentHash !== link.contentHash
  )
    return "held";
  if (!changes.length) return result.reviewReasons.length ? "held" : "unchanged";
  if (changes.every(({ field, kind }) => field === "lineup" && kind === "artist_added"))
    return "rosterAdditions";
  if (
    !result.publishable ||
    changes.some(
      ({ field, kind }) =>
        !(
          (field === "ticketStatus" && kind === "ticket_status_changed") ||
          (field === "ticketsUrl" && kind === "tickets_changed")
        ),
    )
  )
    return "held";
  const newer = await tx.editionProvenance.findFirst({
    where: {
      editionId: baseline.editionId,
      field: { in: changes.map(({ field }) => field) },
      checkedAt: { gt: new Date(link.observedAt) },
    },
    select: { id: true },
  });
  return newer ? "held" : "ordinaryAdmission";
}

type ReplayMatch = Omit<
  Extract<Awaited<ReturnType<typeof lockRecipeReviewInput>>, { status: "stagingMatch" }>,
  "status"
>;

// A stored verifier attributes evidence to the fetch URL while the source retains its logical URL.
function entryEvidenceUrl(candidate: FestivalCandidate, year: number, match?: ReplayMatch) {
  const url = match?.programEntryFetchUrl;
  if (!match || !url || url === candidate.sourceUrl) return candidate.sourceUrl;
  const { preview } = match;
  const [entry] = preview.documents;
  return match.programCompleteCandidate &&
    match.programDiagnostic === false &&
    match.programCandidate === candidate &&
    match.festivalSlug === candidate.festivalSlug &&
    match.entryUrl === candidate.sourceUrl &&
    URL.parse(url)?.origin === URL.parse(match.entryUrl)?.origin &&
    preview.editionYear === year &&
    preview.requiredCollectionComplete &&
    preview.documents.length === 1 &&
    entry.stepId === "entry" &&
    entry.url === match.entryUrl &&
    entry.observedAt === candidate.fetchedAt &&
    /^[a-f0-9]{64}$/.test(entry.documentSha256) &&
    new Set(candidate.evidence.map((e) => e.field)).size === candidate.evidence.length &&
    candidate.evidence.every(
      (e) =>
        e.sourceUrl === url &&
        e.observedAt === entry.observedAt &&
        e.contentHash === entry.documentSha256 &&
        e.excerpt?.trim(),
    )
    ? url
    : null;
}

/** Reconcile the original candidate with the edition and identity projection used by ingestion. */
export async function planProgramCandidate(
  tx: Prisma.TransactionClient,
  baseline: Baseline,
  candidate: FestivalCandidate,
  policy: CandidatePolicy = false,
  reviewMode?: "adminRefresh",
  match?: ReplayMatch,
) {
  if (candidate.city !== undefined && baseline.version !== 5)
    return { status: "blocked" as const, reason: "missingBaseline" as const };
  const festival = await tx.festival.findUnique({
    where: { id: baseline.festivalId, slug: candidate.festivalSlug },
    select: {
      slug: true,
      name: true,
      country: true,
      countryCode: true,
      city: baseline.version === 5,
      officialUrl: true,
      updatedAt: true,
      genres: true,
    },
  });
  if (!festival || (baseline.version === 5 && festival.city !== baseline.city))
    return { status: "blocked" as const, reason: "catalogueChanged" as const };
  if (candidate.camping) {
    if (
      policy !== true ||
      baseline.version !== 5 ||
      festival.countryCode !== candidate.camping.countryCode ||
      campingSourceHost(festival.officialUrl) !== candidate.camping.organizerHost
    )
      return { status: "blocked" as const, reason: "catalogueChanged" as const };
    return {
      status: "planned" as const,
      result: campingReview(candidate),
      artists: [],
      notificationEvents: [],
    };
  }
  const artists = await tx.artist.findMany({
    select: { id: true, slug: true, name: true, aliases: true, identityState: true },
  });
  const announced = baseline.lineup.filter(({ status }) => status === "ANNOUNCED");
  const current: Festival = {
    ...festival,
    city: baseline.version === 5 ? (baseline.city ?? undefined) : undefined,
    updatedAt: festival.updatedAt.toISOString(),
    editionYear: baseline.year,
    startDate: baseline.startDate ?? undefined,
    endDate: baseline.endDate ?? undefined,
    status: lower(baseline.status),
    completeness: lower(baseline.completeness),
    ticketStatus: lower(baseline.tickets.ticketStatus),
    ticketsUrl: baseline.tickets.ticketsUrl ?? undefined,
    headliners: announced
      .filter(({ billing }) => billing === "HEADLINER")
      .map(({ artist }) => artist.name),
    lineup: announced
      .filter(({ billing }) => billing === "LINEUP")
      .map(({ artist }) => artist.name),
  };
  const result = evaluateCandidate(
    current,
    candidate,
    artists,
    entryEvidenceUrl(candidate, baseline.year, match),
  );
  if (policy === true && result.changes.length && !result.reviewReasons.length)
    result.reviewReasons.push(APPROVED_SCOPE_REVIEW);
  if (policy === true) result.publishable = false;
  if (
    match?.programReviewLineupChanges &&
    result.changes.some(({ kind }) => kind === "artist_added" || kind === "headliner_added")
  ) {
    result.publishable = false;
    if (!result.reviewReasons.includes(PROVIDER_REVIEW_WARNING))
      result.reviewReasons.push(PROVIDER_REVIEW_WARNING);
  }
  const cityChange = result.changes.find(({ field }) => field === "city");
  if (cityChange) {
    const reason = "The festival city is shared across editions and requires protected review";
    cityChange.reviewRequired = true;
    cityChange.reason = reason;
    result.publishable = false;
    if (!result.reviewReasons.includes(reason)) result.reviewReasons.push(reason);
  }
  let announcementDecision: AnnouncementDecision | undefined;
  let reviewedCredits: ReturnType<typeof resolveAnnouncementCredits>;
  if (policy === "datedAnnouncement") {
    const { changes } = result;
    const eligible =
      matchesDatedAnnouncement(baseline, result.candidate) &&
      changes.every(
        ({ field, kind, reviewRequired }) =>
          field === "lineup" && kind === "artist_added" && !reviewRequired,
      );
    announcementDecision = !eligible ? "held" : changes.length ? "rosterAdditions" : "unchanged";
  } else if (typeof policy === "object" && "sourceCredits" in policy) {
    reviewedCredits = resolveAnnouncementCredits(result, policy.sourceCredits, artists);
    announcementDecision = !reviewedCredits
      ? "held"
      : result.changes.length
        ? "rosterAdditions"
        : "unchanged";
  } else if (typeof policy === "object")
    announcementDecision = await decidePartialAnnouncement(
      tx,
      baseline,
      result,
      policy.announcementInterval,
    );
  if (announcementDecision && announcementDecision !== "ordinaryAdmission") {
    result.publishable = false;
    if (announcementDecision === "held")
      result.reviewReasons.push("The partial announcement did not prove one eligible change group");
    else if (announcementDecision === "rosterAdditions" && !result.reviewReasons.length)
      result.reviewReasons.push("The approved announcement requires review of lineup additions");
  }
  if (reviewMode === "adminRefresh" && result.publishable) {
    result.publishable = false;
    result.reviewReasons.push("Administrator refresh requires review of changes");
    for (const change of result.changes) change.reviewRequired = true;
  }
  // Navigation alone does not establish that ordinary admission is on sale.
  const notificationChanges =
    candidate.ticketStatus === "available" || candidate.ticketStatus === "low"
      ? result.changes
      : result.changes.filter(({ kind }) => kind !== "tickets_changed");
  return {
    status: "planned" as const,
    result,
    artists,
    ...(announcementDecision && { announcementDecision }),
    ...(reviewedCredits && { reviewedCredits }),
    ...(announcementDecision === "rosterAdditions" &&
      typeof policy === "object" &&
      "creationEvidence" in policy &&
      policy.creationEvidence && { creationEvidence: policy.creationEvidence }),
    notificationEvents:
      announcementDecision && announcementDecision !== "ordinaryAdmission"
        ? []
        : notificationEventsForChanges(current, notificationChanges, result.fetchedAt),
  };
}

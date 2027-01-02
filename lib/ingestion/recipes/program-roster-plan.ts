import { isDeepStrictEqual } from "node:util";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../../database.ts";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import {
  candidateResponseLimit,
  validRosterCreditText,
  validRosterEvidence,
} from "../import-event-transport.mjs";
import { APPROVED_SCOPE_REVIEW, PROVIDER_REVIEW_WARNING } from "../policy.ts";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import type { planProgramCandidate } from "./program-candidate-plan.ts";
import { finalLineupBlocksAdditions, MAX_ROSTER_PROOF_ARTISTS } from "./review-lineup-plan.ts";
import { rosterNameConflicts } from "./roster-name-conflicts.ts";
import { MAX_FIELD_VALUES } from "./schema.ts";

type Plan = Extract<Awaited<ReturnType<typeof planProgramCandidate>>, { status: "planned" }>;
type Baseline = Extract<RecipeCatalogueContext, { version: 4 | 5 }>;
type RosterCredit = { billingText?: string } & (
  { id: string; name: string } | { id: null; name: string; ownerCount: 0 }
);
const groups = [
  { field: "headliners", billing: "HEADLINER", kind: "headliner_added" },
  { field: "lineup", billing: "LINEUP", kind: "artist_added" },
] as const;

// The diff may canonicalize the label. Only zero-owner names lack a canonical ID.
function creditIdentity(credit: RosterCredit | null) {
  return credit ? [credit.id, credit.id === null ? credit.name : null] : null;
}

// The decision appends artists only. The next ordinary run handles these other verified facts.
const nextRunFields = ["status", "city", "ticketsUrl", "ticketStatus"];

const refused = <Cause extends string>(reason: Cause) => ({ status: "blocked" as const, reason });
const unproven = refused("candidateDecisionUnproven");
const unsupported = refused("unsupportedRosterChange");
const changed = refused("catalogueChanged");

/** Derive ordered append-only groups from the entire approved roster and current canonical owners. */
export async function planProgramRosterAdditions(
  tx: DatabaseReader,
  baseline: Baseline,
  { result, artists, announcementDecision, creationEvidence, reviewedCredits }: Plan,
  pageSequence = false,
) {
  const { candidate, changes } = result;
  const { headliners, lineup } = candidate;
  const partial = announcementDecision === "rosterAdditions";
  const firstLineup = pageSequence && baseline.status === "TBA" && candidate.status === "partial";
  // An import never changes a confirmed status, so a partial bill cannot hold the artists back.
  const keepsStatus =
    pageSequence && baseline.status === "CONFIRMED" && candidate.status === "partial";
  const conflicts = rosterNameConflicts([...(headliners ?? []), ...(lineup ?? [])], artists);
  if (conflicts.nameConflictCount) return { ...refused("artistNameConflict"), ...conflicts };
  if (announcementDecision && !partial) return unproven;
  const reviewedGroups = partial
    ? groups.slice(1)
    : groups.filter(({ field }) => !pageSequence || candidate[field]);
  // A bill without ranks may repeat a known headliner. That is not a billing change.
  const unranked = !headliners && candidate.lineupScope === "announcement";
  const pageEvidence = pageSequence ? candidate.evidence : undefined;
  if (
    result.publishable ||
    candidate.warnings.some((warning) => !pageSequence || warning !== PROVIDER_REVIEW_WARNING) ||
    (partial ? headliners !== undefined : !pageSequence && !headliners) ||
    (pageEvidence &&
      (!candidate.startDate ||
        !candidate.endDate ||
        editionDateProblem(baseline.year, candidate.startDate, candidate.endDate) ||
        result.reviewReasons.some(
          (reason) => reason !== PROVIDER_REVIEW_WARNING && reason !== APPROVED_SCOPE_REVIEW,
        ))) ||
    (!lineup && !(pageSequence && headliners)) ||
    // A complete page roster shows removals as changes, and only additions pass below.
    (!pageSequence &&
      (candidate.artistListMode !== "additive" || candidate.lineupScope !== "announcement")) ||
    (!partial &&
      (!pageSequence || candidate.status !== undefined) &&
      candidate.status !== baseline.status.toLowerCase() &&
      !firstLineup &&
      !keepsStatus) ||
    candidate.observedEditionYears.length !== 1 ||
    candidate.observedEditionYears[0] !== baseline.year ||
    (!partial &&
      (candidate.startDate !== baseline.startDate || candidate.endDate !== baseline.endDate)) ||
    (baseline.status === "TBA" && !firstLineup) ||
    (reviewedCredits &&
      ((baseline.startDate === null) !== (baseline.endDate === null) ||
        editionDateProblem(baseline.year, baseline.startDate, baseline.endDate))) ||
    artists.length > MAX_ROSTER_PROOF_ARTISTS ||
    !changes.length ||
    changes.some(
      ({ field, kind, reviewRequired }) =>
        (reviewRequired && (pageSequence || !reviewedCredits)) ||
        !(
          reviewedGroups.some((group) => group.field === field && group.kind === kind) ||
          (pageSequence && nextRunFields.includes(field))
        ),
    )
  )
    return unsupported;
  if (pageEvidence && !pageEvidence.every(validRosterEvidence)) return unproven;

  const owners = artistAliasIndex(artists, { orthography: true });
  const identity = new Map(artists.map((artist) => [artist.id, artist]));
  const labels = { headliners: headliners ?? [], lineup: lineup ?? [] };
  const pending = [...(pageSequence ? labels.headliners : []), ...labels.lineup].filter(
    (name) => owners(name).length === 0,
  );
  if (
    pending.length &&
    (artists.length + pending.length > MAX_ROSTER_PROOF_ARTISTS ||
      pending.length > MAX_FIELD_VALUES ||
      (!pageSequence &&
        (!partial ||
          !creationEvidence ||
          !isDeepStrictEqual(
            creationEvidence.credits
              .map(({ name }) => name)
              .filter((name) => pending.includes(name)),
            pending,
          ))))
  )
    return unsupported;
  const resolve = (label: string): RosterCredit | null => {
    const found = owners(label);
    const credit = pageSequence ? { billingText: label } : {};
    if (!found.length && pending.includes(label))
      return { ...credit, id: null, name: label, ownerCount: 0 as const };
    const artist = found.length === 1 ? identity.get(found[0].id) : undefined;
    return artist && ["LINKED", "UNRESOLVED", "RETRYABLE"].includes(artist.identityState)
      ? { ...credit, id: artist.id, name: artist.name }
      : null;
  };
  const existing = new Map(baseline.lineup.map((entry) => [entry.artistId, entry]));
  const seen = new Set<string>();
  const additions = [];
  for (const { field, billing } of reviewedGroups) {
    const observed = labels[field].map(resolve);
    if (observed.some((artist) => artist === null)) return unsupported;
    const roster = observed.filter((artist) => artist !== null);
    for (const { id } of roster) {
      if (id === null) continue;
      const current = existing.get(id);
      if (
        seen.has(id) ||
        (pageSequence &&
          current &&
          (current.status !== "ANNOUNCED" || (current.billing !== billing && !unranked)))
      )
        return unsupported;
      seen.add(id);
    }
    const orderedCurrent = baseline.lineup
      .filter((entry) => entry.billing === billing && entry.status === "ANNOUNCED")
      .map(({ artistId }) => artistId);
    if (
      !partial &&
      !pageSequence &&
      !isDeepStrictEqual(
        roster.filter(({ id }) => id !== null && existing.has(id)).map(({ id }) => id),
        orderedCurrent,
      )
    )
      return unsupported;

    const added = roster.filter(({ id }) => id === null || !existing.has(id));
    const expected = changes
      .filter((change) => change.field === field)
      .map(({ after }) => (after ? resolve(after) : null));
    if (
      pageSequence
        ? !isDeepStrictEqual(added.map(creditIdentity), expected.map(creditIdentity))
        : !isDeepStrictEqual(added, expected)
    )
      return unsupported;
    // Every witness is returned for review. Use the oldest one for the freshness fence.
    const evidence = pageEvidence
      ? pageEvidence
          .filter((item) => item.field === field)
          .toSorted((left, right) => left.observedAt.localeCompare(right.observedAt))[0]
      : candidate.evidence.find((item) => item.field === field);
    if (
      evidence?.adapter !== "recipe-program" ||
      (!partial &&
        !pageSequence &&
        (evidence.sourceUrl !== result.sourceUrl || evidence.observedAt !== result.fetchedAt)) ||
      !evidence.contentHash ||
      !evidence.excerpt
    )
      return unproven;
    if (
      pageSequence &&
      added.some(
        ({ name, billingText }) =>
          !validRosterCreditText(name) || !validRosterCreditText(billingText),
      )
    )
      return unproven;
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
  if (!additions.length) return unsupported;
  if (
    pageEvidence &&
    Buffer.byteLength(JSON.stringify({ additions, pageEvidence })) > candidateResponseLimit - 4096
  )
    return unproven;
  const { EditionProvenance, FestivalEdition } = tx.orm.public;
  const { editionId, year } = baseline;
  const finality = await FestivalEdition.where({ id: editionId, recordState: "CURRENT", year })
    .select("finalLineupFingerprint")
    .first();
  if (!finality) return changed;
  if (finalLineupBlocksAdditions(finality)) return unsupported;
  // The acts of one page share one check. The acts of a page sequence have their own.
  const checkedAt = partial ? additions[0].evidence.observedAt : result.fetchedAt;
  const checks = additions.map(({ field, evidence }) => ({
    field,
    checkedAt: new Date(pageSequence ? evidence.observedAt : checkedAt),
  }));
  const fresher = await EditionProvenance.where({ editionId })
    .where((note) =>
      or(
        ...checks.map((check) =>
          and(note.field.eq(check.field), note.checkedAt.gt(check.checkedAt)),
        ),
      ),
    )
    .select("id")
    .first();
  return fresher ? changed : { status: "planned" as const, additions };
}

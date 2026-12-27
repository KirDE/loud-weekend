import type { ArrivalObservation } from "../catalog/arrival-import.ts";
import type { CampingObservation } from "../catalog/camping-import.ts";
import type { LifecycleProposal } from "../domain/edition-lifecycle-review.ts";
import type { OverviewObservation } from "../catalog/overview-import.ts";
import type { SaleStartObservation } from "../catalog/sale-start-import.ts";
import type { TicketCategoriesObservation } from "../catalog/ticket-categories-import.ts";
import type { VenueObservation } from "../catalog/venue-import.ts";
import type { Festival } from "../domain/festival.ts";

export const INGESTION_SCHEMA_VERSION = 1 as const;
export type RefreshPolicy = "daily" | "every_3_days" | "weekly" | "archived";
export type ParserStrategy =
  "json_ld_event" | "html_fallback" | "official_markup" | "manual_review";

export type FestivalSource = {
  festivalSlug: string;
  url: string;
  strategies: ParserStrategy[];
  refreshPolicy: RefreshPolicy;
  enabled: boolean;
  editionYear: number;
  fetchUrl?: string;
  followLinkPattern?: string;
  headers?: Record<string, string>;
  manualReviewReason?: string;
};

export type FieldEvidence = {
  field:
    | "camping"
    | "arrival"
    | "venue"
    | "overview"
    | "saleStart"
    | "ticketCategories"
    | keyof Pick<
        Festival,
        | "startDate"
        | "endDate"
        | "city"
        | "headliners"
        | "lineup"
        | "ticketsUrl"
        | "ticketStatus"
        | "timetable"
        | "status"
      >;
  sourceUrl: string;
  observedAt: string;
  excerpt?: string;
  contentHash?: string;
  adapter?: string;
};

export type FestivalCandidate = Partial<
  Pick<
    Festival,
    | "startDate"
    | "endDate"
    | "city"
    | "headliners"
    | "lineup"
    | "ticketsUrl"
    | "ticketStatus"
    | "status"
  >
> & {
  // An unranked news announcement adds members; absence is not a cancellation.
  lineupScope?: "announcement";
  camping?: CampingObservation;
  arrival?: ArrivalObservation;
  venue?: VenueObservation;
  overview?: OverviewObservation;
  saleStart?: SaleStartObservation;
  ticketCategories?: TicketCategoriesObservation;
  /** A pause announced for the edition. Only the lifecycle review can publish it. */
  lifecycle?: LifecycleProposal;
  /** Announcement feeds add artists; absence is not a removal. */
  artistListMode?: "additive";
  /** Explicit producer provenance; persisted with normalized candidate evidence. */
  ticketSupplement?: {
    sourceUrl: string;
    ticketUrl: string;
    editionYear: number;
    scope?: { namespace: string; productId: string };
  };
  /** Edition observations from the strategy that supplied each merged proposal field. */
  fieldEditionYears?: Partial<Record<Exclude<FieldEvidence["field"], "timetable">, number[]>>;
  timetable?: { date: string; stage: string; start: string; artist: string }[];
  schemaVersion: typeof INGESTION_SCHEMA_VERSION;
  festivalSlug: string;
  sourceUrl: string;
  fetchedAt: string;
  evidence: FieldEvidence[];
  warnings: string[];
  observedEditionYears: number[];
};

export type ChangeKind =
  | "date_changed"
  | "city_changed"
  | "artist_added"
  | "artist_removed"
  | "headliner_added"
  | "headliner_removed"
  | "tickets_changed"
  | "ticket_status_changed"
  | "timetable_published"
  | "status_changed";
export type FestivalChange = {
  kind: ChangeKind;
  field: string;
  before?: string;
  after?: string;
  reviewRequired: boolean;
  reason?: string;
};
export type IngestionResult = {
  schemaVersion: typeof INGESTION_SCHEMA_VERSION;
  festivalSlug: string;
  sourceUrl: string;
  fetchedAt: string;
  changes: FestivalChange[];
  candidate: FestivalCandidate;
  publishable: boolean;
  reviewReasons: string[];
};

/** A complete candidate may review known date corrections while holding any other ambiguity. */
export function requiresProgramCandidateDateDecision(result: IngestionResult) {
  return (
    !result.publishable &&
    result.candidate.warnings.length === 0 &&
    result.reviewReasons.length === 1 &&
    result.reviewReasons[0] === "date_changed requires review" &&
    result.changes.some(({ reviewRequired }) => reviewRequired) &&
    result.changes.every(({ kind, reviewRequired }) => !reviewRequired || kind === "date_changed")
  );
}

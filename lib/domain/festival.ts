import type { EnumValue } from "../database.ts";
import type { PublicEditionLifecycle } from "./edition-lifecycle-review.ts";
import type { PublicTicketOffers } from "./ticket-offer-proposal.ts";
import type { EditionFreshness } from "./freshness.ts";

// Catalogue shapes are independent of the live, repository-backed seed data.
export type TimetableEntry = {
  date: string;
  stage: string;
  start: string;
  sourcePerformanceId?: string;
  window?: { startsAt: string; endsAt: string };
  artist: string;
  timeZone: string;
  status: "scheduled" | "cancelled";
  sourceUrl: string;
  observedAt: string;
};

export type FestivalVenue = {
  name: string;
  source: string;
  checkedOn: string;
  latitude: number;
  longitude: number;
};

export type ReviewedEditionOrganizer = Readonly<{
  editionYear: number;
  name: string;
  url?: string;
}>;

export type LineupDayAppearance = {
  artist: string;
  artistSlug: string;
  dates: string[];
  cancelled: boolean;
  /** Billed as a headliner. Another act on the bill can have the same name. */
  headliner?: true;
  sourceUrl?: string;
  observedAt?: string;
};

type TripFactSource = { sourceUrl: string; checkedOn: string };
type TripFactDescription = Record<"en" | "de" | "ru", string>;

export type PublicCampingFact = TripFactSource &
  (
    | { field: "arrival"; earliestDate: string }
    | {
        field: Exclude<EnumValue<"EditionCampingField">, "arrival">;
        description: TripFactDescription;
      }
  );

export type PublicArrivalFact = TripFactSource & {
  kind: EnumValue<"EditionArrivalKind">;
  description: TripFactDescription;
};

export type Festival = {
  slug: string;
  name: string;
  country: string;
  countryCode: string;
  city?: string;
  startDate?: string;
  endDate?: string;
  dateLabel?: string;
  headliners: string[];
  lineup: string[];
  /** The slugs behind a name that different acts on the bill share, in the order of the bill. */
  namesakes?: Readonly<Record<string, readonly string[]>>;
  finalLineup?: true;
  officialUrl: string;
  /** A reviewed logo is stored; without one the page must not request the image. */
  hasLogo?: true;
  ticketsUrl?: string;
  /** The page of the festival series on setlist.fm. */
  setlistUrl?: string;
  ticketOffers?: PublicTicketOffers;
  playlistUrl?: string;
  reviewedPlaylistLinks?: { spotify?: string; youtube_music?: string };
  freshness?: EditionFreshness;
  sourceDeprecated?: boolean;
  sourceDeprecatedAt?: string;
  status: "confirmed" | "partial" | "tba";
  editionYear?: number;
  /** Approved factual notice; independent of canonical ticket/date fields. */
  editionLifecycle?: PublicEditionLifecycle;
  completeness?: "complete" | "partial" | "tba";
  ticketStatus:
    | "available"
    | "low"
    | "not_on_sale"
    | "sold_out"
    | "day_tickets_only"
    | "sales_ended"
    | "free"
    | "unavailable"
    | "unknown";
  updatedAt: string;
  genres: string[];
  coordinates?: { latitude: number; longitude: number };
  venue?: FestivalVenue;
  organizer?: ReviewedEditionOrganizer;
  comparisonTripFacts?: { camping: PublicCampingFact[]; arrival: PublicArrivalFact[] };
  timetable?: TimetableEntry[];
  lineupDays?: LineupDayAppearance[];
};

export type PlaylistUnmatchedReasons = {
  noEligibleTrack?: number;
  duplicateTrack?: number;
  lookupIncomplete?: number;
};

export type PlaylistCoverage = {
  reportedArtists: number;
  verified?: {
    matchedArtists: number;
    eligibleArtists: number;
    unmatchedReasons?: PlaylistUnmatchedReasons;
  };
  tracks: number;
  recordedAt: string;
};

export type PlaylistStatus = {
  spotifyUrl?: string;
  youtubeMusicUrl?: string;
  youtubeMusicArtists?: number;
  youtubeMusicTracks?: number;
  coverage?: { spotify?: PlaylistCoverage; youtubeMusic?: PlaylistCoverage };
  artists: number;
  tracks: number;
  updatedAt: string;
};

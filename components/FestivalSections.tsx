"use client";

import type { ReactNode } from "react";
import type { PublicFestivalOverview } from "@/lib/catalog/festival-overviews";
import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { FestivalEdition } from "@/lib/domain/edition";
import type {
  Festival,
  PlaylistStatus,
  PublicArrivalFact,
  PublicCampingFact,
} from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { editionDateInterval } from "@/lib/festival-dates";
import { hasAnnouncedLineup } from "@/lib/festival-lineup";
import { calendarEligible } from "@/lib/planning";
import { FestivalCamping } from "./FestivalCamping";
import { FestivalLineup } from "./FestivalLineup";
import { FestivalOverview } from "./FestivalOverview";
import { FestivalPlaylistActions } from "./FestivalPlaylistActions";
import { FestivalTicketOffers } from "./FestivalTicketOffers";
import { useLanguage } from "./LanguageProvider";
import { PageSections } from "./PageSections";
import {
  FestivalCalendar,
  FestivalTravel,
  festivalMap,
  useSavedDirectionsOrigin,
} from "./PlanningTools";
import { StageTimetable } from "./StageTimetable";

const labels = {
  en: {
    lineup: "Lineup",
    timetable: "Timetable",
    tickets: "Tickets",
    travel: "Travel",
    camping: "Camping",
    calendar: "Calendar",
  },
  de: {
    lineup: "Line-up",
    timetable: "Zeitplan",
    tickets: "Tickets",
    travel: "Anreise",
    camping: "Camping",
    calendar: "Kalender",
  },
  ru: {
    lineup: "Лайнап",
    timetable: "Расписание",
    tickets: "Билеты",
    travel: "Проезд",
    camping: "Кемпинг",
    calendar: "Календарь",
  },
};

/** Everything between the header and the sources, in the same order on both pages of a festival. */
export function FestivalSections({
  item,
  recordState = "current",
  artistSlugs,
  lineupDayArtistSlugs,
  artistPopularity,
  legacyFavoriteSlugs,
  arrivalFacts,
  campingFacts,
  overview,
  playlist,
  playlistRefreshFailures,
  children,
}: {
  item: Omit<Festival, "headliners" | "lineup" | "timetable"> &
    Pick<FestivalEdition, "headliners" | "lineup" | "timetable">;
  recordState?: FestivalEdition["recordState"];
  artistSlugs: Readonly<Record<string, string>>;
  lineupDayArtistSlugs?: readonly string[];
  artistPopularity?: Readonly<Record<string, number | null>>;
  legacyFavoriteSlugs?: Readonly<Record<string, string>>;
  arrivalFacts: readonly PublicArrivalFact[];
  campingFacts: readonly PublicCampingFact[];
  overview?: PublicFestivalOverview;
  playlist?: PlaylistStatus;
  playlistRefreshFailures?: PlaylistRefreshFailures;
  /** More tools for the trip, between the calendar and the playlist. */
  children?: ReactNode;
}) {
  const { language } = useLanguage();
  const origin = useSavedDirectionsOrigin();
  const copy = labels[language];
  const paused = editionOnHiatus(item);
  const current = recordState === "current";
  const { editionYear } = item;
  const map = current ? festivalMap(item, arrivalFacts) : null;
  const offers = current && !paused ? item.ticketOffers : undefined;
  // The reviewed day list still reports the cancelled acts when no announced act is left.
  const days = current && !paused ? item.lineupDays : undefined;
  const exists = {
    lineup: hasAnnouncedLineup(item) || Boolean(days?.length),
    timetable: !paused && Boolean(item.timetable?.length),
    tickets: Boolean(offers),
    travel: arrivalFacts.length > 0 || map !== null,
    camping: campingFacts.length > 0,
    calendar:
      calendarEligible(item) &&
      (editionYear === undefined || editionDateInterval({ ...item, editionYear }) !== null),
  };
  const sections = (Object.keys(exists) as (keyof typeof exists)[]).filter((id) => exists[id]);
  return (
    <>
      <PageSections sections={sections.map((id) => ({ id, label: copy[id] }))} />
      <div className="festivalLayout">
        <div>
          {!paused && <FestivalOverview overview={overview} />}
          {exists.lineup && (
            <FestivalLineup
              key={editionYear}
              item={item}
              days={days}
              artistSlugs={artistSlugs}
              lineupDayArtistSlugs={lineupDayArtistSlugs}
              artistPopularity={artistPopularity}
              legacyFavoriteSlugs={legacyFavoriteSlugs}
            />
          )}
          {!paused && (
            <StageTimetable
              entries={item.timetable}
              slug={item.slug}
              year={editionYear}
              archived={recordState === "archived"}
            />
          )}
          {offers && (
            <div id="tickets">
              <FestivalTicketOffers value={offers} locale={language} />
            </div>
          )}
          <FestivalTravel item={item} facts={arrivalFacts} map={map} origin={origin} />
          <FestivalCamping facts={campingFacts} />
        </div>
        <div>
          {exists.calendar && <FestivalCalendar item={item} />}
          {children}
          <FestivalPlaylistActions
            item={{ ...item, recordState }}
            playlist={playlist}
            playlistRefreshFailures={playlistRefreshFailures}
          />
        </div>
      </div>
    </>
  );
}

import type { CatalogSnapshot } from "./repository";
import { latestDate } from "./freshness";
import { festivalDateInterval } from "../festival-dates";
import { hasAnnouncedLineup } from "../festival-lineup";
import { isCalendarDate } from "../domain/edition-dates";
import { editionOnHiatus } from "../edition-lifecycle";
import { isOnOfficialSite } from "../official-site";
import { festivalDay, isOfficialTimetableSource, timetableEntrySchema } from "../timetables";

export function summarizeDataQuality(
  catalog: Pick<CatalogSnapshot, "festivals" | "editions">,
  now = Date.now(),
) {
  const current = catalog.editions.filter(({ recordState }) => recordState === "current");
  const verifiedTime = (value?: string) => (value && Date.parse(value) <= now ? value : undefined);
  const summary = {
    total: catalog.festivals.length,
    hiatus: 0,
    dates: 0,
    lineup: 0,
    lineupDayCoverage: 0,
    tickets: 0,
    ticketCategories: 0,
    timetable: 0,
    dateEvidence: 0,
    lineupEvidence: 0,
    checked: 0,
    stale: 0,
    notChecked: 0,
    lastRecentCheck: undefined as string | undefined,
  };
  for (const festival of catalog.festivals) {
    const freshness = festival.freshness;
    const checkAt = verifiedTime(freshness?.lastSuccessfulSourceCheckAt);
    // Exact-edition monitoring excludes archived sources. The older
    // catalogue badge also describes retired sources outside that scope.
    if (freshness?.sourceCheckStale ?? festival.sourceDeprecated) {
      summary.stale += 1;
    } else if (checkAt) {
      summary.checked += 1;
      summary.lastRecentCheck = latestDate([summary.lastRecentCheck, checkAt]);
    } else {
      summary.notChecked += 1;
    }
    // A paused edition still has source health, but retained facts are not published coverage.
    if (editionOnHiatus(festival)) {
      summary.hiatus += 1;
      continue;
    }
    const dateInterval = festivalDateInterval(festival);
    if (dateInterval) summary.dates += 1;
    if (hasAnnouncedLineup(festival)) summary.lineup += 1;
    // Day assignments are published separately from timed stage schedules.
    const { startDate, endDate, lineupDays } = festival;
    if (dateInterval && startDate && endDate && lineupDays?.length) {
      if (
        lineupDays.some(({ cancelled, dates, sourceUrl, observedAt }) => {
          if (cancelled || !dates.length || !sourceUrl || !verifiedTime(observedAt)) return false;
          return (
            isOnOfficialSite(sourceUrl, festival.officialUrl, { plainPage: true }) &&
            dates.every((date) => isCalendarDate(date) && date >= startDate && date <= endDate)
          );
        })
      )
        summary.lineupDayCoverage += 1;
    }
    if (festival.ticketStatus !== "unknown") summary.tickets += 1;
    const offers = festival.ticketOffers;
    if (
      offers &&
      offers.editionYear === festival.editionYear &&
      verifiedTime(offers.observedAt) &&
      offers.offers.length > 0
    )
      summary.ticketCategories += 1;
    // A verified range may span New Year. Without both dates, fall back to the edition year.
    const scheduleYear = dateInterval && festival.endDate ? undefined : festival.editionYear;
    const hasUsableSchedule = festival.timetable?.some(
      (entry) =>
        entry.status === "scheduled" &&
        verifiedTime(entry.observedAt) &&
        timetableEntrySchema.safeParse(entry).success &&
        (!festival.startDate || festivalDay(entry) >= festival.startDate) &&
        (!festival.endDate || festivalDay(entry) <= festival.endDate) &&
        isOfficialTimetableSource(entry.sourceUrl, festival.officialUrl) &&
        (scheduleYear === undefined || Number(entry.date.slice(0, 4)) === scheduleYear),
    );
    if (hasUsableSchedule) summary.timetable += 1;
  }
  for (const edition of current) {
    const proof = new Set(
      edition.provenance
        .filter(({ checkedAt }) => verifiedTime(checkedAt))
        .map(({ field }) => (field === "finalLineup" ? "lineup" : field)),
    );
    if (proof.has("dates") || (proof.has("startDate") && proof.has("endDate")))
      summary.dateEvidence += 1;
    if (proof.has("lineup")) summary.lineupEvidence += 1;
  }
  return summary;
}

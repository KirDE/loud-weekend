import { festivalDay, timetableEntrySchema } from "../timetables.ts";

export const offlineTimetableWhere = () =>
  ({
    timeZone: { not: null },
    sourceUrl: { not: null },
    observedAt: { lte: new Date() },
  }) as const;

export const offlineTimetableSelect = {
  date: true,
  stage: true,
  start: true,
  artistName: true,
  timeZone: true,
  status: true,
  sourceUrl: true,
  observedAt: true,
} as const;

type TimetableRow = {
  date: Date;
  stage: string;
  start: string;
  artistName: string;
  timeZone: string | null;
  status: string;
  sourceUrl: string | null;
  observedAt: Date | null;
};

export function projectOfflinePerformance(
  row: TimetableRow,
  edition: { startDate: Date | null; endDate: Date | null },
) {
  const calendarDate = row.date.toISOString().slice(0, 10);
  // Edition dates can be corrected after a timetable was imported.
  const day = new Date(festivalDay({ date: calendarDate, start: row.start }));
  if ((edition.startDate && day < edition.startDate) || (edition.endDate && day > edition.endDate))
    return [];
  const entry = timetableEntrySchema.safeParse({
    date: calendarDate,
    stage: row.stage,
    start: row.start,
    artist: row.artistName,
    timeZone: row.timeZone,
    status: row.status === "CANCELLED" ? "cancelled" : "scheduled",
    sourceUrl: row.sourceUrl,
    observedAt: row.observedAt?.toISOString(),
  });
  if (!entry.success) return [];
  // The source URL validates the stored proof but is not part of either download.
  const { date, stage, start, artist, timeZone, status, observedAt } = entry.data;
  return [{ date, stage, start, artist, timeZone, status, checkedAt: observedAt }];
}

import { and } from "@prisma/orm-postgres/orm-client";
import type { Fields } from "../database.ts";
import { festivalDay, timetableEntrySchema } from "../timetables.ts";

/** Older rows without explicit evidence cannot inherit a default zone or checked time. */
export const hasOfflineEvidence = (row: Fields<"TimetablePerformance">) =>
  and(row.timeZone.isNotNull(), row.sourceUrl.isNotNull(), row.observedAt.lte(new Date()));

export const offlineTimetableFields = [
  "date",
  "stage",
  "start",
  "artistName",
  "timeZone",
  "status",
  "sourceUrl",
  "observedAt",
] as const;

type TimetableRow = {
  date: string;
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
  edition: { startDate: string | null; endDate: string | null },
) {
  // Edition dates can be corrected after a timetable was imported.
  const day = festivalDay(row);
  if ((edition.startDate && day < edition.startDate) || (edition.endDate && day > edition.endDate))
    return [];
  const entry = timetableEntrySchema.safeParse({
    date: row.date,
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

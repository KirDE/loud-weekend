import { all, and } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader } from "../database.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import {
  hasOfflineEvidence,
  offlineTimetableFields,
  projectOfflinePerformance,
} from "./offline-timetable.ts";
import { parseOfflineTrip } from "../../public/offline-trips.mjs";

const maximumScheduleRows = 800;

async function readSnapshot(tx: DatabaseReader, slug: string, year: number) {
  const edition = await tx.orm.public.FestivalEdition.where((row) =>
    and(
      row.festival.some({ slug }),
      row.year.eq(year),
      row.recordState.in(["CURRENT", "ARCHIVED"]),
    ),
  )
    .select("id", "recordState", "startDate", "endDate", "sourceUpdatedAt")
    .include("festival", (festival) => festival.select("name", "city", "country"))
    .include("archivedFestival", (festival) => festival.select("name", "city", "country"))
    .first();
  if (!edition) return null;
  const { id, startDate, endDate } = edition;
  if (
    edition.recordState === "CURRENT" &&
    (await readApprovedEditionLifecyclesInSnapshot(tx, [id])).has(id)
  )
    return null;
  const timetable = await tx.orm.public.TimetablePerformance.where({ editionId: id })
    .where((row) => (startDate ? row.date.gte(startDate) : all()))
    // The last night can end on the next calendar date. The projection checks the festival day.
    .where((row) => (endDate ? row.date.lte(dayAfter(endDate)) : all()))
    .where(hasOfflineEvidence)
    .orderBy([(row) => row.date.asc(), (row) => row.start.asc(), (row) => row.stage.asc()])
    .limit(maximumScheduleRows + 1)
    .select(...offlineTimetableFields)
    .all();
  return { edition, timetable };
}

const dayAfter = (day: string) => new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);

/** Pass a RepeatableRead transaction to read its snapshot. */
export async function readPublishedOfflineTrip(slug: string, year: number, tx?: DatabaseReader) {
  const snapshot = tx
    ? await readSnapshot(tx, slug, year)
    : await (
        await import("../database.ts")
      ).database.transaction((snapshotTx) => readSnapshot(snapshotTx, slug, year), {
        isolationLevel: "RepeatableRead",
      });
  if (!snapshot) return null;
  const { edition, timetable } = snapshot;
  // Do not present the first page of a saturated query as a complete schedule.
  if (timetable.length > maximumScheduleRows)
    throw new Error("Public trip timetable exceeds the download limit");
  const { name, city, country } = edition.archivedFestival ?? edition.festival!;
  const { startDate, endDate } = edition;
  const trip = parseOfflineTrip({
    version: 1,
    slug,
    year,
    name,
    location: [city, country].filter(Boolean).join(", ") || null,
    startDate,
    endDate,
    updatedAt: edition.sourceUpdatedAt.toISOString(),
    timetable: timetable.flatMap((performance) => projectOfflinePerformance(performance, edition)),
  });
  if (!trip) throw new Error("Invalid public trip data");
  return trip;
}

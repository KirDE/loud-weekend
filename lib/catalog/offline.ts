import { createHash } from "node:crypto";
import type { DatabaseReader } from "../database.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import {
  hasOfflineEvidence,
  offlineTimetableFields,
  projectOfflinePerformance,
} from "./offline-timetable.ts";
import { catalogReadLimits } from "./read-limits.ts";

type OfflineEdition = {
  year: number;
  festival: { slug: string; name: string };
  startDate: string | null;
  endDate: string | null;
  timetable: Parameters<typeof projectOfflinePerformance>[0][];
};
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function projectOfflineCatalog(rows: readonly OfflineEdition[], editionYear: number) {
  if (!Number.isInteger(editionYear) || editionYear < 1000 || editionYear > 9999)
    throw new Error("Offline catalogue unavailable");
  const festivals = rows
    .map((row) => ({
      slug: row.festival.slug,
      name: row.festival.name,
      startDate: row.startDate,
      endDate: row.endDate,
      timetable: row.timetable
        .flatMap((performance) => projectOfflinePerformance(performance, row))
        .map(({ date, stage, start, artist, timeZone, status }) => ({
          date,
          stage,
          start,
          artist,
          timeZone,
          status,
        }))
        .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b))),
    }))
    .sort((a, b) => compare(a.slug, b.slug));
  return {
    schemaVersion: 1,
    dataVersion: `festivals-${editionYear}-v1`,
    editionYear,
    // A live deterministic representation has no build/generation timestamp.
    generatedAt: null,
    timetableStatus: festivals.some((festival) => festival.timetable.length)
      ? "published"
      : "not-published",
    festivals,
  };
}

/** Pass a RepeatableRead transaction to read its snapshot. */
export async function readOfflineCatalog(snapshot?: DatabaseReader) {
  if (snapshot) return readSnapshot(snapshot);
  const { database } = await import("../database.ts");
  return database.transaction(readSnapshot, {
    isolationLevel: "RepeatableRead",
    ...catalogReadLimits,
  });
}

async function readSnapshot(tx: DatabaseReader) {
  // Festivals move to their next edition one by one, so current editions can have different years.
  const rows = await tx.orm.public.FestivalEdition.where({ recordState: "CURRENT" })
    // The service worker refuses a catalogue that contains a festival twice.
    .orderBy([(edition) => edition.festivalId.asc(), (edition) => edition.year.desc()])
    .distinctOn("festivalId")
    .select("id", "year", "startDate", "endDate")
    .include("festival", (festival) => festival.select("slug", "name"))
    .include("timetable", (performance) =>
      performance.where(hasOfflineEvidence).select(...offlineTimetableFields),
    )
    .all();
  if (!rows.length) throw new Error("Offline catalogue unavailable");
  // Approved historical notice, not fresh inventory. Pending/rejected do not
  // suppress events; damaged latest/approved proof throws (HTTP 503).
  const paused = await readApprovedEditionLifecyclesInSnapshot(
    tx,
    rows.map(({ id }) => id),
  );
  const scheduled = rows
    .filter(({ id }) => !paused.has(id))
    .map((row) => ({ ...row, festival: row.festival! }));
  // A nonempty catalogue with every edition paused is a valid empty schedule.
  return projectOfflineCatalog(scheduled, Math.max(...rows.map(({ year }) => year)));
}

export async function serveOfflineCatalog(
  request: Request,
  read: () => Promise<ReturnType<typeof projectOfflineCatalog>> = () => readOfflineCatalog(),
) {
  try {
    // Always read before evaluating validators, including wildcard validators.
    const body = JSON.stringify(await read());
    const revision = createHash("sha256").update(body).digest("hex");
    const etag = `"${revision}"`;
    const headers = new Headers({
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=0, must-revalidate, no-transform",
      ETag: etag,
      "X-Catalog-Revision": revision,
    });
    const matches = request.headers
      .get("if-none-match")
      ?.split(",")
      .some((value) => {
        const tag = value.trim();
        return tag === "*" || tag === etag || tag === `W/${etag}`;
      });
    if (matches) return new Response(null, { status: 304, headers });
    return new Response(body, { headers });
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}

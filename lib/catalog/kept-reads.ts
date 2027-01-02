import type { DatabaseReader } from "../database.ts";
import { constantSql } from "../database-values.ts";

/** No page shows a kept read that is older, whatever changed. docs/performance/catalogue-mobile.md */
const MAX_KEPT_MS = 5 * 60_000;

/** A committed change in one of these tables replaces every kept read at the next request. */
export const watchedTables = [
  "Festival",
  "FestivalLogo",
  "FestivalEdition",
  "FestivalSource",
  "EditionArchivedFestival",
  "EditionVenue",
  "EditionOrganizer",
  "EditionProvenance",
  "EditionArrivalFact",
  "EditionCampingFact",
  "EditionLineupDayAllocation",
  "LineupEntry",
  "TimetablePerformance",
  "FestivalPlaylist",
  "FestivalPlaylistLink",
  "Artist",
  "FormerArtist",
  "ArtistIdentity",
  "ArtistLink",
  "ArtistProvenance",
  "CatalogPublication",
  "EditionLifecycleReviewDecision",
  "TicketOfferReviewDecision",
] as const;

// PostgreSQL stamps each row with the transaction that wrote it (xmin). An insert, update or delete changes
// the row count or the sum, whichever process made it and without a trigger or a counter row. Should
// overlapping transactions ever balance out exactly, MAX_KEPT_MS still applies.
const stamps = watchedTables.map(
  (table) => `(SELECT concat(count(*), ':', sum(xmin::text::bigint)) FROM "${table}")`,
);
const versionSql = constantSql(`SELECT concat_ws(' ', ${stamps.join(", ")}) AS version`);

export type ReuseRead<Result> = (
  tx: DatabaseReader,
  read: () => Promise<Result>,
) => Promise<Result>;

export async function readCatalogueVersion(tx: DatabaseReader) {
  const stored = tx.raw.sql(versionSql).returnsRow({ version: "pg/text@1" });
  const [{ version }] = await tx.query(stored.build());
  return version;
}

/** Many requests share a kept result, so a page must not be able to change it. */
function deepFreeze<Value>(value: Value): Value {
  if (value instanceof Map || value instanceof Set)
    throw new TypeError("A kept read must hold plain objects: a frozen Map or Set still changes");
  if (typeof value === "object" && value !== null)
    Object.values(Object.freeze(value)).forEach(deepFreeze);
  return value;
}

/**
 * Keeps the last result per key for as long as the catalogue has the same version. Call it in the
 * RepeatableRead transaction of the read, so that version and result describe the same state.
 */
export function createKeptReads<Result>(maxKeptMs = MAX_KEPT_MS) {
  const kept = new Map<string, { version: string; readAt: number; result: Result }>();
  return (key: string): ReuseRead<Result> =>
    async (tx, read) => {
      const readAt = performance.now();
      const version = await readCatalogueVersion(tx);
      const last = kept.get(key);
      if (last?.version === version && readAt - last.readAt < maxKeptMs) return last.result;
      const result = deepFreeze(await read());
      kept.set(key, { version, readAt, result });
      return result;
    };
}

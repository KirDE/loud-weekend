import { createHash } from "node:crypto";
import { constantSql } from "../database-values.ts";
import { readSnapshot, type Database } from "../database.ts";

// Fixed catalogue allowlist, never credentials/account tables. No contents are printed.
export const preservationTables = [
  "Festival",
  "FestivalEdition",
  "Artist",
  "ArtistIdentity",
  "ArtistLink",
  "ArtistProvenance",
  "LineupEntry",
  "EditionProvenance",
  "TimetablePerformance",
  "FestivalPlaylist",
  "FestivalSource",
  "AssetBlob",
  "FestivalLogo",
] as const;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => compare(a, b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
const hash = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
export function auditDatabasePreservation(database: Database) {
  return readSnapshot(
    database,
    async (tx) => {
      const tables: Record<string, { count: number; sha256: string }> = {};
      for (const table of preservationTables) {
        const records = tx.raw.sql(
          constantSql(`SELECT to_jsonb(record) AS value FROM "${table}" AS record`),
        );
        const rows = await tx.query(records.returnsRow({ value: "pg/jsonb@1" }).build());
        const ordered = rows
          .map((row) => canonical(row.value))
          .sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
        tables[table] = { count: rows.length, sha256: hash(ordered) };
      }
      return { tables, hash: hash(tables) };
    },
    60_000,
  );
}

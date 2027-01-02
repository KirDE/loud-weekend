import { all, and, or } from "@prisma/orm-postgres/orm-client";
import type { Database, DatabaseReader } from "./database.ts";

export function normalizeOriginName(name: string) {
  return name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizePostalCode(code: string) {
  return normalizeOriginName(code).replaceAll(" ", "");
}

// GeoNames stores some codes with a country prefix (Latvia "LV-2103", Luxembourg "L-1009") and others without.
// The one-letter prefix counts only directly before a digit: the British "L1" and "GL1" are different codes.
function postalKeyForms(postalKey: string, countryCode: string | null) {
  if (!countryCode) return [postalKey];
  const country = countryCode.toLowerCase();
  const code = postalKey.replace(new RegExp(`^(?:${country}|${country[0]}(?=\\d))`), "");
  const forms = [postalKey, code, country + code];
  return /^\d/.test(code) ? [...forms, country[0] + code] : forms;
}

export const geographicOriginFields = [
  "id",
  "countryCode",
  "name",
  "region",
  "postalCode",
  "latitude",
  "longitude",
] as const;

export async function searchOrigins(
  database: Database,
  input: { query: string; countryCode: string | null },
) {
  const searchName = normalizeOriginName(input.query);
  const postalKeys = postalKeyForms(normalizePostalCode(input.query), input.countryCode);
  return database.transaction(
    async ({ orm }) => {
      const origins = orm.public.GeographicOrigin.where((origin) =>
        input.countryCode ? origin.countryCode.eq(input.countryCode) : all(),
      );
      const available = (await origins.select("id").first()) !== null;
      const places = await origins
        .where((origin) =>
          or(
            origin.postalKey.in(postalKeys),
            and(origin.postalCode.isNull(), origin.searchName.like(`${searchName}%`)),
          ),
        )
        .orderBy([
          (origin) => origin.postalCode.asc(),
          (origin) => origin.searchName.asc(),
          (origin) => origin.countryCode.asc(),
          (origin) => origin.id.asc(),
        ])
        .select(...geographicOriginFields)
        .limit(15)
        .all();
      return { available, places };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

type CountrySnapshot = {
  cached?: { countries: readonly string[]; expiresAt: number };
  pending?: Promise<readonly string[]>;
};
const countrySnapshots = new WeakMap<object, CountrySnapshot>();
const countrySnapshotLifetimeMs = 60_000;

// Lazy per-client snapshots: no timer/worker, no cross-database sharing, no per-request table scan.
export async function readOriginCountries(
  client: Pick<DatabaseReader, "orm">,
  now: () => number = Date.now,
): Promise<readonly string[]> {
  let snapshot = countrySnapshots.get(client);
  if (!snapshot) {
    snapshot = {};
    countrySnapshots.set(client, snapshot);
  }
  if (snapshot.cached && snapshot.cached.expiresAt > now()) return snapshot.cached.countries;
  if (snapshot.pending) return snapshot.pending;
  const current = snapshot;
  const read = async () => {
    const rows = await client.orm.public.GeographicOrigin.orderBy((row) => row.countryCode.asc())
      .distinctOn("countryCode")
      .select("countryCode")
      .all();
    const countries = Object.freeze(rows.map((row) => row.countryCode));
    current.cached = { countries, expiresAt: now() + countrySnapshotLifetimeMs };
    return countries;
  };
  const pending = read().finally(() => {
    current.pending = undefined;
  });
  current.pending = pending;
  return pending;
}

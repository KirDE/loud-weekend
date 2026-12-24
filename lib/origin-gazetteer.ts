import type { PrismaClient } from "@prisma/client";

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

export const geographicOriginSelect = {
  id: true,
  countryCode: true,
  name: true,
  region: true,
  postalCode: true,
  latitude: true,
  longitude: true,
} as const;

export async function searchOrigins(
  db: PrismaClient,
  input: { query: string; countryCode: string | null },
) {
  const searchName = normalizeOriginName(input.query);
  const postalKeys = postalKeyForms(normalizePostalCode(input.query), input.countryCode);
  const where = input.countryCode ? { countryCode: input.countryCode } : {};
  const [available, places] = await db.$transaction(
    [
      db.geographicOrigin.findFirst({ where, select: { id: true } }),
      db.geographicOrigin.findMany({
        where: {
          ...where,
          OR: [
            { postalKey: { in: postalKeys } },
            { postalCode: null, searchName: { startsWith: searchName } },
          ],
        },
        orderBy: [
          { postalCode: "asc" },
          { searchName: "asc" },
          { countryCode: "asc" },
          { id: "asc" },
        ],
        select: geographicOriginSelect,
        take: 15,
      }),
    ],
    { isolationLevel: "RepeatableRead" },
  );
  return { available: Boolean(available), places };
}

type CountrySnapshot = {
  cached?: { countries: readonly string[]; expiresAt: number };
  pending?: Promise<readonly string[]>;
};
const countrySnapshots = new WeakMap<Pick<PrismaClient, "geographicOrigin">, CountrySnapshot>();
const countrySnapshotLifetimeMs = 60_000;

// Lazy per-client snapshots: no timer/worker, no cross-database sharing, no per-request table scan.
export async function readOriginCountries(
  client: Pick<PrismaClient, "geographicOrigin">,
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
  const pending = client.geographicOrigin
    .groupBy({ by: ["countryCode"], orderBy: { countryCode: "asc" } })
    .then((rows) => {
      const countries = Object.freeze(rows.map((row) => row.countryCode));
      current.cached = { countries, expiresAt: now() + countrySnapshotLifetimeMs };
      return countries;
    })
    .finally(() => {
      current.pending = undefined;
    });
  current.pending = pending;
  return pending;
}

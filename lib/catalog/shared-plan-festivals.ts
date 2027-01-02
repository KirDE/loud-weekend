import type { Database } from "../database.ts";
import type { Festival } from "../domain/festival";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import { legacyPlannerYear } from "../planner-storage";
import { isPublicEdition } from "./season-attendance";

export type SharedPlanFestival = Pick<Festival, "slug" | "name"> &
  Partial<
    Pick<
      Festival,
      "city" | "startDate" | "endDate" | "editionYear" | "officialUrl" | "editionLifecycle"
    >
  >;

/**
 * Public catalogue facts for shared attendance, one row for each chosen edition.
 * Slug-only choices belong to the original 2027 planner. They stay listed by name without a public edition.
 */
export async function readSharedPlanFestivals(
  database: Database,
  slugs: string[],
  seasonKeys: string[] = [],
): Promise<SharedPlanFestival[]> {
  const chosen = new Set([...slugs.map((slug) => `${legacyPlannerYear}:${slug}`), ...seasonKeys]);
  if (!chosen.size) return [];
  return database.transaction(
    async (tx) => {
      const festivals = await tx.orm.public.Festival.where((festival) =>
        festival.slug.in([...chosen].map((key) => key.slice(5))),
      )
        .orderBy([(festival) => festival.catalogOrder.asc(), (festival) => festival.slug.asc()])
        .select("slug", "name", "city", "officialUrl")
        .include("editions", (edition) =>
          edition
            .where(isPublicEdition)
            .orderBy((row) => row.year.asc())
            .select("id", "year", "recordState", "startDate", "endDate")
            .include("archivedFestival", (festival) =>
              festival.select("name", "city", "officialUrl"),
            ),
        )
        .all();
      const rows = festivals.map((festival) => ({
        ...festival,
        editions: festival.editions.filter(({ year }) => chosen.has(`${year}:${festival.slug}`)),
      }));
      const current = rows.flatMap(({ editions }) =>
        editions.filter(({ recordState }) => recordState === "CURRENT").map(({ id }) => id),
      );
      const lifecycles = await readApprovedEditionLifecyclesInSnapshot(tx, current);
      return rows.flatMap(({ editions, city, ...festival }) => {
        const item = { ...festival, city: city ?? undefined };
        const listed = editions.map((edition) => ({
          ...item,
          ...(edition.archivedFestival && {
            ...edition.archivedFestival,
            city: edition.archivedFestival.city ?? undefined,
          }),
          editionYear: edition.year,
          startDate: edition.startDate ?? undefined,
          endDate: edition.endDate ?? undefined,
          editionLifecycle: lifecycles.get(edition.id),
        }));
        const unlisted =
          chosen.has(`${legacyPlannerYear}:${festival.slug}`) &&
          !editions.some(({ year }) => year === legacyPlannerYear);
        return unlisted ? [item, ...listed] : listed;
      });
    },
    { isolationLevel: "RepeatableRead" },
  );
}

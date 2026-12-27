import type { PrismaClient } from "@prisma/client";
import type { Festival } from "../domain/festival";
import { readApprovedEditionLifecyclesInSnapshot } from "../ingestion/edition-lifecycle-proposal-store.ts";
import { legacyPlannerYear } from "../planner-storage";
import { catalogReadLimits } from "./read-limits";
import { publicEditionWhere } from "./season-attendance";

export type SharedPlanFestival = Pick<Festival, "slug" | "name"> &
  Partial<
    Pick<
      Festival,
      "city" | "startDate" | "endDate" | "editionYear" | "officialUrl" | "editionLifecycle"
    >
  >;

const dateOnly = (value: Date | null) => value?.toISOString().slice(0, 10);

/**
 * Public catalogue facts for shared attendance, one row for each chosen edition.
 * Slug-only choices belong to the original 2027 planner. They stay listed by name without a public edition.
 */
export async function readSharedPlanFestivals(
  db: PrismaClient,
  slugs: string[],
  seasonKeys: string[] = [],
): Promise<SharedPlanFestival[]> {
  const chosen = new Set([...slugs.map((slug) => `${legacyPlannerYear}:${slug}`), ...seasonKeys]);
  if (!chosen.size) return [];
  return db.$transaction(
    async (tx) => {
      const festivals = await tx.festival.findMany({
        where: { slug: { in: [...chosen].map((key) => key.slice(5)) } },
        orderBy: [{ catalogOrder: "asc" }, { slug: "asc" }],
        select: {
          slug: true,
          name: true,
          city: true,
          officialUrl: true,
          editions: {
            where: publicEditionWhere,
            orderBy: { year: "asc" },
            select: {
              id: true,
              year: true,
              recordState: true,
              startDate: true,
              endDate: true,
              archivedFestival: { select: { name: true, city: true, officialUrl: true } },
            },
          },
        },
      });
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
          startDate: dateOnly(edition.startDate),
          endDate: dateOnly(edition.endDate),
          editionLifecycle: lifecycles.get(edition.id),
        }));
        const unlisted =
          chosen.has(`${legacyPlannerYear}:${festival.slug}`) &&
          !editions.some(({ year }) => year === legacyPlannerYear);
        return unlisted ? [item, ...listed] : listed;
      });
    },
    { isolationLevel: "RepeatableRead", maxWait: catalogReadLimits.maxWait },
  );
}

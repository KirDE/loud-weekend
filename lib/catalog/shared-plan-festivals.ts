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

/** Public catalogue facts for shared attendance. Slug-only choices belong to the original 2027 planner. */
export async function readSharedPlanFestivals(
  db: PrismaClient,
  slugs: string[],
): Promise<SharedPlanFestival[]> {
  if (!slugs.length) return [];
  return db.$transaction(
    async (tx) => {
      const rows = await tx.festival.findMany({
        where: { slug: { in: slugs } },
        orderBy: [{ catalogOrder: "asc" }, { slug: "asc" }],
        select: {
          slug: true,
          name: true,
          city: true,
          officialUrl: true,
          editions: {
            where: { ...publicEditionWhere, year: legacyPlannerYear },
            select: { id: true, recordState: true, startDate: true, endDate: true },
          },
        },
      });
      const current = rows.flatMap(({ editions }) =>
        editions.filter(({ recordState }) => recordState === "CURRENT").map(({ id }) => id),
      );
      const lifecycles = await readApprovedEditionLifecyclesInSnapshot(tx, current);
      return rows.map(({ editions: [edition], city, ...festival }) => ({
        ...festival,
        city: city ?? undefined,
        ...(edition && {
          editionYear: legacyPlannerYear,
          startDate: dateOnly(edition.startDate),
          endDate: dateOnly(edition.endDate),
          editionLifecycle: lifecycles.get(edition.id),
        }),
      }));
    },
    { isolationLevel: "RepeatableRead", maxWait: catalogReadLimits.maxWait },
  );
}

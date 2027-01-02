import { z } from "zod";
import type { Prisma, PrismaClient } from "@prisma/client";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { Fields } from "../database.ts";
import { seasonAttendanceKey } from "../planner-storage.ts";

const payload = z
  .object({
    seasonAttendance: z
      .record(z.string().regex(seasonAttendanceKey), z.enum(["going", "maybe", "not-going"]))
      .refine((entries) => Object.keys(entries).length <= 1000),
  })
  .strict();

/** Synced choices by `year:festival`. The sync API stores no other document, so anything else is empty. */
export function storedSeasonAttendance(value: unknown) {
  const parsed = payload.safeParse(value);
  return parsed.success ? parsed.data.seasonAttendance : {};
}

/** The editions whose announced acts have an artist page. */
export const artistEditionWhere = {
  OR: [{ recordState: "ARCHIVED", snapshotAt: { not: null } }, { recordState: "CURRENT" }],
} satisfies Prisma.FestivalEditionWhereInput;

/** The editions that the public season and edition pages can show. */
export const publicEditionWhere = {
  OR: [
    ...artistEditionWhere.OR,
    { recordState: "TRACKING", provenance: { some: { field: "edition" } } },
  ],
} satisfies Prisma.FestivalEditionWhereInput;

/** The same rules for Prisma 8. The others go with their last reader (#1524). */
export const isArtistEdition = (edition: Fields<"FestivalEdition">) =>
  or(
    and(edition.recordState.eq("ARCHIVED"), edition.snapshotAt.isNotNull()),
    edition.recordState.eq("CURRENT"),
  );
export const isPublicEdition = (edition: Fields<"FestivalEdition">) =>
  or(
    isArtistEdition(edition),
    and(edition.recordState.eq("TRACKING"), edition.provenance.some({ field: "edition" })),
  );

export async function verifiedSeasonAttendance(
  db: PrismaClient,
  value: unknown,
  previous: unknown,
) {
  const parsed = payload.safeParse(value);
  if (!parsed.success) return null;
  const prior = payload.safeParse(previous);
  // Retain existing entries when their edition is no longer listed. New entries
  // must correspond to exact editions that the public season pages can show.
  const newKeys = Object.keys(parsed.data.seasonAttendance).filter(
    (key) => !prior.success || !(key in prior.data.seasonAttendance),
  );
  if (!newKeys.length) return parsed.data;
  const editions = await db.festivalEdition.count({
    where: {
      AND: [
        {
          OR: newKeys.map((key) => ({
            year: Number(key.slice(0, 4)),
            festival: { slug: key.slice(5) },
          })),
        },
        publicEditionWhere,
      ],
    },
  });
  return editions === newKeys.length ? parsed.data : null;
}

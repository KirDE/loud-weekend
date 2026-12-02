import {
  EditionCompleteness,
  FestivalStatus,
  LineupBilling,
  LineupEntryStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

const MAX_LINEUP_ENTRIES = 2_048;
const MAX_CONTEXT_BYTES = 256 * 1_024;

const lineupEntry = z.strictObject({
  artistId: z.string().min(1),
  billing: z.enum(LineupBilling),
  position: z.number().int(),
  status: z.enum(LineupEntryStatus),
});
const catalogueContextV1 = z.strictObject({
  version: z.literal(1),
  editionId: z.string().min(1),
  festivalId: z.string().min(1),
  year: z.number().int(),
  startDate: z.iso.date().nullable(),
  endDate: z.iso.date().nullable(),
  status: z.enum(FestivalStatus),
  completeness: z.enum(EditionCompleteness),
  organizerName: z.string().nullable(),
  lineup: z.array(z.unknown()).max(MAX_LINEUP_ENTRIES).pipe(z.array(lineupEntry)),
});

export type RecipeCatalogueContext = z.infer<typeof catalogueContextV1>;

/** Decode only the version we know and only for the immutable draft's edition. */
export function decodeRecipeCatalogueContext(value: Prisma.JsonValue, editionId: string) {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CONTEXT_BYTES) return null;
  const parsed = catalogueContextV1.safeParse(value);
  return parsed.success && parsed.data.editionId === editionId ? parsed.data : null;
}

const date = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;

/** Read the comparison baseline inside the original claim snapshot; never use it to authorize writes. */
export async function readRecipeCatalogueContext(
  tx: Pick<Prisma.TransactionClient, "festivalEdition">,
  editionId: string,
) {
  const { id, festivalId, year, startDate, endDate, status, completeness, organizer, lineup } =
    await tx.festivalEdition.findUniqueOrThrow({
      where: { id: editionId, recordState: "CURRENT" },
      select: {
        id: true,
        festivalId: true,
        year: true,
        startDate: true,
        endDate: true,
        status: true,
        completeness: true,
        organizer: { select: { name: true, startDate: true, endDate: true } },
        lineup: {
          take: MAX_LINEUP_ENTRIES + 1,
          orderBy: [{ billing: "asc" }, { position: "asc" }],
          select: { artistId: true, billing: true, position: true, status: true },
        },
      },
    });
  const firstDay = date(startDate);
  const lastDay = date(endDate);
  const context: RecipeCatalogueContext = {
    version: 1,
    editionId: id,
    festivalId,
    year,
    startDate: firstDay,
    endDate: lastDay,
    status,
    completeness,
    organizerName:
      organizer && date(organizer.startDate) === firstDay && date(organizer.endDate) === lastDay
        ? organizer.name
        : null,
    lineup,
  };
  if (
    lineup.length > MAX_LINEUP_ENTRIES ||
    Buffer.byteLength(JSON.stringify(context), "utf8") > MAX_CONTEXT_BYTES
  )
    throw new Error("Recipe catalogue comparison context exceeds its size limit");
  return catalogueContextV1.parse(context);
}

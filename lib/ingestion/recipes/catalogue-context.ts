import { isDeepStrictEqual } from "node:util";
import {
  EditionCompleteness,
  FestivalStatus,
  LineupBilling,
  LineupEntryStatus,
  TicketStatus,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";
import { importedEditionWhere } from "../../catalog/new-edition.ts";
import { sha256Text } from "./capture.ts";

const MAX_LINEUP_ENTRIES = 2_048;
const MAX_TICKET_PROVENANCE_ROWS = 2_048;
const MAX_CONTEXT_BYTES = 256 * 1_024;

const lineupEntry = z.strictObject({
  artistId: z.string().min(1),
  billing: z.enum(LineupBilling),
  position: z.number().int(),
  status: z.enum(LineupEntryStatus),
});
const editionContext = z.strictObject({
  editionId: z.string().min(1),
  festivalId: z.string().min(1),
  year: z.number().int(),
  startDate: z.iso.date().nullable(),
  endDate: z.iso.date().nullable(),
  status: z.enum(FestivalStatus),
  completeness: z.enum(EditionCompleteness),
  organizerName: z.string().nullable(),
});
const boundedLineup = z.array(z.unknown()).max(MAX_LINEUP_ENTRIES);
const catalogueContextV1 = editionContext.extend({
  version: z.literal(1),
  lineup: boundedLineup.pipe(z.array(lineupEntry)),
});
const lineupEntryWithIdentity = lineupEntry.extend({
  artist: z.strictObject({ name: z.string().min(1), aliases: z.array(z.string()) }),
});
const catalogueContextV2 = editionContext.extend({
  version: z.literal(2),
  lineup: boundedLineup.pipe(z.array(lineupEntryWithIdentity)),
});
const catalogueContextV3 = catalogueContextV2.extend({
  version: z.literal(3),
  organizerPublicationId: z.string().min(1).nullable(),
});
const catalogueContextV4 = catalogueContextV3.extend({
  version: z.literal(4),
  tickets: z.strictObject({
    ticketStatus: z.enum(TicketStatus),
    ticketsUrl: z.string().nullable(),
    provenanceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});
const catalogueContextV5 = catalogueContextV4.extend({
  version: z.literal(5),
  city: z.string().nullable(),
});
const catalogueContext = z.discriminatedUnion("version", [
  catalogueContextV1,
  catalogueContextV2,
  catalogueContextV3,
  catalogueContextV4,
  catalogueContextV5,
]);

export class RecipeCatalogueContextError extends Error {}

export type RecipeCatalogueContext = z.infer<typeof catalogueContext>;
type LiveCatalogueVersion = 3 | 4 | 5;
type LiveCatalogueContext<Version extends LiveCatalogueVersion = LiveCatalogueVersion> = Extract<
  RecipeCatalogueContext,
  { version: Version }
>;
type CatalogueReader = Pick<Prisma.TransactionClient, "festivalEdition" | "editionProvenance">;

/** Decode supported versions as stored and only for the immutable draft's edition. */
export function decodeRecipeCatalogueContext(value: Prisma.JsonValue, editionId: string) {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CONTEXT_BYTES) return null;
  const parsed = catalogueContext.safeParse(value);
  return parsed.success && parsed.data.editionId === editionId ? parsed.data : null;
}

const date = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;

/** Read the comparison baseline inside the original claim snapshot; never use it to authorize writes. */
export function readRecipeCatalogueContext(
  tx: CatalogueReader,
  editionId: string,
): Promise<LiveCatalogueContext<3>>;
export function readRecipeCatalogueContext<Version extends LiveCatalogueVersion>(
  tx: CatalogueReader,
  editionId: string,
  version: Version,
): Promise<LiveCatalogueContext<Version>>;
export async function readRecipeCatalogueContext(
  tx: CatalogueReader,
  editionId: string,
  version: LiveCatalogueVersion = 3,
): Promise<LiveCatalogueContext> {
  const edition = await tx.festivalEdition.findUnique({
    where: { id: editionId, ...importedEditionWhere },
    select: {
      id: true,
      festivalId: true,
      year: true,
      startDate: true,
      endDate: true,
      status: true,
      completeness: true,
      ticketStatus: true,
      ticketsUrl: true,
      festival: version === 5 ? { select: { city: true } } : false,
      organizer: { select: { name: true, startDate: true, endDate: true, publicationId: true } },
      lineup: {
        take: MAX_LINEUP_ENTRIES + 1,
        orderBy: [{ billing: "asc" }, { position: "asc" }],
        select: {
          artistId: true,
          billing: true,
          position: true,
          status: true,
          artist: { select: { name: true, aliases: true } },
        },
      },
    },
  });
  if (!edition) throw new RecipeCatalogueContextError("Recipe edition is not current");
  const { id, festivalId, year, startDate, endDate, status, completeness, organizer, lineup } =
    edition;
  const firstDay = date(startDate);
  const lastDay = date(endDate);
  const context: z.infer<typeof catalogueContextV3> = {
    version: 3,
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
    organizerPublicationId: organizer?.publicationId ?? null,
    lineup,
  };
  let captured: LiveCatalogueContext = context;
  if (version !== 3) {
    const withTickets = {
      ...context,
      version: 4 as const,
      tickets: {
        ticketStatus: edition.ticketStatus,
        ticketsUrl: edition.ticketsUrl,
        provenanceSha256: await ticketProvenanceDigest(tx, editionId),
      },
    };
    captured =
      version === 5 ? { ...withTickets, version: 5, city: edition.festival.city } : withTickets;
  }
  if (
    lineup.length > MAX_LINEUP_ENTRIES ||
    Buffer.byteLength(JSON.stringify(captured), "utf8") > MAX_CONTEXT_BYTES
  )
    throw new RecipeCatalogueContextError(
      "Recipe catalogue comparison context exceeds its size limit",
    );
  const schema =
    captured.version === 5
      ? catalogueContextV5
      : captured.version === 4
        ? catalogueContextV4
        : catalogueContextV3;
  const checked = schema.safeParse(captured);
  if (!checked.success)
    throw new RecipeCatalogueContextError("Invalid recipe catalogue comparison context");
  return checked.data;
}

async function ticketProvenanceDigest(
  tx: Pick<Prisma.TransactionClient, "editionProvenance">,
  editionId: string,
) {
  const rows = await tx.editionProvenance.findMany({
    where: { editionId, field: { in: ["ticketStatus", "ticketsUrl"] } },
    orderBy: { id: "asc" },
    select: { id: true, field: true, url: true, checkedAt: true, note: true },
    take: MAX_TICKET_PROVENANCE_ROWS + 1,
  });
  const serialized = JSON.stringify(
    rows.map(({ id, field, url, checkedAt, note }) => [id, field, url, checkedAt, note]),
  );
  if (
    rows.length > MAX_TICKET_PROVENANCE_ROWS ||
    Buffer.byteLength(serialized, "utf8") > MAX_CONTEXT_BYTES
  )
    throw new RecipeCatalogueContextError("Ticket provenance exceeds its comparison limits");
  return sha256Text(serialized);
}

/** Historical version-2 pins remain reviewable, but lack the provenance fence for application. */
export function catalogueContextMatches(
  current: LiveCatalogueContext,
  baseline: Extract<RecipeCatalogueContext, { version: 2 | LiveCatalogueVersion }>,
) {
  if (baseline.version !== 2) return isDeepStrictEqual(current, baseline);
  if (current.version !== 3) return false;
  const { organizerPublicationId: _publication, ...previousShape } = current;
  return isDeepStrictEqual({ ...previousShape, version: 2 }, baseline);
}

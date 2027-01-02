import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { isImportedEdition } from "../../catalog/new-edition.ts";
import type { DatabaseReader } from "../../database.ts";
import { enumValues, listValues } from "../../database-values.ts";
import { sha256Text } from "./capture.ts";

const MAX_LINEUP_ENTRIES = 2_048;
const MAX_TICKET_PROVENANCE_ROWS = 2_048;
const MAX_CONTEXT_BYTES = 256 * 1_024;

const lineupEntry = z.strictObject({
  artistId: z.string().min(1),
  billing: z.enum(enumValues("LineupBilling")),
  position: z.number().int(),
  status: z.enum(enumValues("LineupEntryStatus")),
});
const editionContext = z.strictObject({
  editionId: z.string().min(1),
  festivalId: z.string().min(1),
  year: z.number().int(),
  startDate: z.iso.date().nullable(),
  endDate: z.iso.date().nullable(),
  status: z.enum(enumValues("FestivalStatus")),
  completeness: z.enum(enumValues("EditionCompleteness")),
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
    ticketStatus: z.enum(enumValues("TicketStatus")),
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

/** Decode supported versions as stored and only for the immutable draft's edition. */
export function decodeRecipeCatalogueContext(value: unknown, editionId: string) {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_CONTEXT_BYTES) return null;
  const parsed = catalogueContext.safeParse(value);
  return parsed.success && parsed.data.editionId === editionId ? parsed.data : null;
}

/** Read the comparison baseline inside the original claim snapshot; never use it to authorize writes. */
export function readRecipeCatalogueContext(
  tx: DatabaseReader,
  editionId: string,
): Promise<LiveCatalogueContext<3>>;
export function readRecipeCatalogueContext<Version extends LiveCatalogueVersion>(
  tx: DatabaseReader,
  editionId: string,
  version: Version,
): Promise<LiveCatalogueContext<Version>>;
export async function readRecipeCatalogueContext(
  tx: DatabaseReader,
  editionId: string,
  version: LiveCatalogueVersion = 3,
): Promise<LiveCatalogueContext> {
  const edition = await tx.orm.public.FestivalEdition.where({ id: editionId })
    .where(isImportedEdition)
    .include("festival", (festival) => festival.select("city"))
    .include("organizer")
    .include("lineup", (entries) =>
      entries
        .orderBy([(entry) => entry.billing.asc(), (entry) => entry.position.asc()])
        .limit(MAX_LINEUP_ENTRIES + 1)
        .include("artist", (artist) => artist.select("name", "aliases")),
    )
    .first();
  if (!edition) throw new RecipeCatalogueContextError("Recipe edition is not current");
  const { id, festivalId, year, startDate, endDate, status, completeness, organizer } = edition;
  const lineup = edition.lineup.map(({ artistId, billing, position, status, artist }) => ({
    artistId,
    billing,
    position,
    status,
    artist: { name: artist!.name, aliases: listValues(artist!.aliases) },
  }));
  const context: z.infer<typeof catalogueContextV3> = {
    version: 3,
    editionId: id,
    festivalId,
    year,
    startDate,
    endDate,
    status,
    completeness,
    organizerName:
      organizer?.startDate === startDate && organizer.endDate === endDate ? organizer.name : null,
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
      version === 5 ? { ...withTickets, version: 5, city: edition.festival!.city } : withTickets;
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

async function ticketProvenanceDigest({ orm }: DatabaseReader, editionId: string) {
  const rows = await orm.public.EditionProvenance.where({ editionId })
    .where((note) => note.field.in(["ticketStatus", "ticketsUrl"]))
    .orderBy((note) => note.id.asc())
    .limit(MAX_TICKET_PROVENANCE_ROWS + 1)
    .select("id", "field", "url", "checkedAt", "note")
    .all();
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

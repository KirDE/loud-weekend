import { or } from "@prisma/orm-postgres/orm-client";
import { enumValues } from "../database-values.ts";
import { z } from "zod";
import type { Database } from "../database.ts";
import { isCalendarDate } from "../domain/edition-dates.ts";

const lowercase = <Value extends string>(value: Value) => value.toLowerCase() as Lowercase<Value>;
const date = z.string().refine(isCalendarDate).nullable();
const ticketStatus = z
  .string()
  .toUpperCase()
  .pipe(z.enum(enumValues("TicketStatus")))
  .transform(lowercase);
const editionStatus = z
  .string()
  .toUpperCase()
  .pipe(z.enum(enumValues("FestivalStatus")))
  .transform(lowercase);
const acts = z.array(z.string().trim().min(1));

const valueChange = z
  .discriminatedUnion("field", [
    z.object({ field: z.literal(["startDate", "endDate"]), before: date, after: date }),
    z.object({ field: z.literal("ticketStatus"), before: ticketStatus, after: ticketStatus }),
    z.object({ field: z.literal("status"), before: editionStatus, after: editionStatus }),
  ])
  .refine(({ before, after }) => before !== after);
const rosterChange = z.object({ added: acts, removed: acts });
const recordedChanges = z.object({ changes: z.array(z.looseObject({ field: z.string() })) });
const candidateReference = z.object({ candidateId: z.string() });

export type PublishedChange =
  | z.infer<typeof valueChange>
  | { field: "ticketsUrl" }
  | { field: "actsAdded" | "actsRemoved" | "lineupDays"; acts: string[] };

type Publication = {
  source: string;
  affectedArtistIds: string[];
  evidence: unknown;
};
type RecordedChange = { field: string; [key: string]: unknown };

const candidateId = ({ evidence }: Publication) =>
  candidateReference.safeParse(evidence).data?.candidateId;

function onlyRecord(records: RecordedChange[], fields: string[]) {
  const matches = records.filter(({ field }) => fields.includes(field));
  return matches.length === 1 ? matches[0] : undefined;
}

function readFieldChange(field: string, records: RecordedChange[]): PublishedChange | null {
  if (field === "ticketsUrl") return { field };
  const record = onlyRecord(records, [field]);
  if (!record) return null;
  const { before = null, after = null } = record;
  return valueChange.safeParse({ field, before, after }).data ?? null;
}

function readLineupChanges(
  { source, affectedArtistIds }: Publication,
  fields: string[],
  records: RecordedChange[],
  artists: { id: string; name: string }[],
): PublishedChange[] | null {
  const allocation = fields.includes("lineupDays");
  if (source === "ADMIN" && !allocation) {
    const change = rosterChange.safeParse(onlyRecord(records, fields)).data;
    const changes = [
      { field: "actsAdded" as const, acts: change?.added ?? [] },
      { field: "actsRemoved" as const, acts: change?.removed ?? [] },
    ].filter((entry) => entry.acts.length);
    return changes.length ? changes : null;
  }
  // Importers only append acts, so every artist on their receipt joined the lineup.
  const names = artists.filter(({ id }) => affectedArtistIds.includes(id)).map(({ name }) => name);
  if (!names.length || names.length !== affectedArtistIds.length) return null;
  // One receipt can name two records that were joined later.
  return [{ field: allocation ? "lineupDays" : "actsAdded", acts: [...new Set(names)] }];
}

/**
 * Read what each publication changed from its own receipt and the candidate diffs it published.
 * The reader returns null without complete, valid details. Never fill them from the catalogue.
 */
export async function publishedChangeReader(
  database: Database,
  festivalSlug: string,
  publications: Publication[],
) {
  const candidateIds = publications.flatMap((publication) => candidateId(publication) ?? []);
  const artistIds = publications.flatMap(({ affectedArtistIds }) => affectedArtistIds);
  const [diffs, artists] = await Promise.all([
    candidateIds.length
      ? database.orm.public.IngestionDiff.where((diff) => diff.candidateId.in(candidateIds))
          .where((diff) => diff.candidate.some({ festivalSlug, reviewState: "PUBLISHED" }))
          .where((diff) => diff.field.in(["startDate", "endDate", "ticketStatus", "status"]))
          .select("candidateId", "field", "beforeValue", "afterValue")
          .all()
      : [],
    artistIds.length
      ? database.orm.public.Artist.where((artist) =>
          or(
            artist.id.in(artistIds),
            artist.formerArtists.some((former) => former.id.in(artistIds)),
          ),
        )
          .select("id", "name")
          .include("formerArtists", (former) => former.select("id"))
          .orderBy((artist) => artist.name.asc())
          .all()
      : [],
  ]);
  const artistNames = artists.flatMap(({ id, name, formerArtists }) =>
    [id, ...formerArtists.map((former) => former.id)].map((artistId) => ({ id: artistId, name })),
  );

  return (publication: Publication, fields: string[]): PublishedChange[] | null => {
    const records =
      recordedChanges.safeParse(publication.evidence).data?.changes ??
      diffs
        .filter((diff) => diff.candidateId === candidateId(publication))
        .map(({ field, beforeValue: before, afterValue: after }) => ({ field, before, after }));
    if (fields.some((field) => ["lineup", "headliners", "lineupDays"].includes(field)))
      return readLineupChanges(publication, fields, records, artistNames);
    const changes = fields.flatMap((field) => readFieldChange(field, records) ?? []);
    return changes.length === fields.length ? changes : null;
  };
}

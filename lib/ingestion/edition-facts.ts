import { createHash } from "node:crypto";
import { arrivalRows, type ArrivalObservation } from "../catalog/arrival-import.ts";
import { campingRows, type CampingObservation } from "../catalog/camping-import.ts";
import { overviewRow, type OverviewObservation } from "../catalog/overview-import.ts";
import { saleStartRow, type SaleStartObservation } from "../catalog/sale-start-import.ts";
import {
  storedTicketCategories,
  ticketCategoriesRow,
  type TicketCategoriesObservation,
} from "../catalog/ticket-categories-import.ts";
import { venueRow, type VenueObservation } from "../catalog/venue-import.ts";
import { holdsGuidance } from "../catalog/reviewed-edition.ts";
import type { DatabaseReader } from "../database.ts";
import { INGESTION_SCHEMA_VERSION, type FestivalCandidate, type IngestionResult } from "./types.ts";

/** Facts of one edition that a recipe may supply for review. Each kind has its own authority. */
export const editionFactKinds = [
  "camping",
  "arrival",
  "venue",
  "overview",
  "saleStart",
  "ticketCategories",
] as const;
export type EditionFactKind = (typeof editionFactKinds)[number];
type FactHolder = Partial<Record<EditionFactKind, unknown>>;
type FactsIn<Holder extends FactHolder> = {
  [Kind in EditionFactKind]: { kind: Kind; value: NonNullable<Holder[Kind]> };
}[EditionFactKind];

/** The kind that an approved authority or a candidate names, with its value. */
export function editionFactsIn<Holder extends FactHolder>(holder: Holder) {
  for (const kind of editionFactKinds) {
    const value = holder[kind];
    if (value) return { kind, value } as FactsIn<Holder>;
  }
}

/** An authority for edition facts covers exactly its own kind. Any other authority covers none. */
export function matchesEditionFactScope(authority: FactHolder, allowedFields: readonly string[]) {
  const kind = editionFactsIn(authority)?.kind;
  return kind
    ? allowedFields.length === 1 && allowedFields[0] === kind
    : !editionFactKinds.some((other) => allowedFields.includes(other));
}

/** Camping keeps the decision of its stored events. All other kinds share one signed decision. */
export const editionFactDecision = (kind: EditionFactKind) =>
  kind === "camping" ? ("camping" as const) : ("editionFacts" as const);

export const isEditionFactDecision = (decision?: string) =>
  decision === "camping" || decision === "editionFacts";

/** Facts wait for the decision of their kind. That decision applies to nothing else. */
export function matchesEditionFactDecision(holder: FactHolder, decision?: string) {
  const kind = editionFactsIn(holder)?.kind;
  return kind ? decision === editionFactDecision(kind) : !isEditionFactDecision(decision);
}

export function currentEditionFactEvidence(observedAt: string, now: Date) {
  const age = now.getTime() - Date.parse(observedAt);
  return age >= 0 && age <= 86_400_000;
}

export function editionFactsCandidate(
  kind: EditionFactKind,
  observation: Omit<ArrivalObservation, "facts"> & {
    facts:
      | ArrivalObservation["facts"]
      | CampingObservation["facts"]
      | OverviewObservation["facts"]
      | SaleStartObservation["facts"]
      | TicketCategoriesObservation["facts"]
      | VenueObservation["facts"];
  },
  html: string,
  fetchedAt: string,
): FestivalCandidate {
  const { festivalSlug, sourceUrl, editionYear } = observation;
  return {
    schemaVersion: INGESTION_SCHEMA_VERSION,
    festivalSlug,
    sourceUrl,
    fetchedAt,
    [kind]: observation,
    warnings: [],
    observedEditionYears: [editionYear],
    evidence: [
      {
        field: kind,
        sourceUrl,
        observedAt: fetchedAt,
        contentHash: createHash("sha256").update(html).digest("hex"),
        excerpt: `Organizer ${kind} guidance`,
        adapter: `${kind}-guidance-v1`,
      },
    ],
  };
}

export function editionFactsReview(
  candidate: FestivalCandidate,
  kind: EditionFactKind,
  renewal = false,
): IngestionResult {
  const { schemaVersion, festivalSlug, sourceUrl, fetchedAt } = candidate;
  return {
    schemaVersion,
    festivalSlug,
    sourceUrl,
    fetchedAt,
    candidate,
    changes: [],
    publishable: false,
    reviewReasons: renewal ? [] : [`Festival ${kind} requires protected importer review`],
  };
}

/** The published rows that an approval of this candidate would replace. */
export async function storedEditionFacts(
  tx: DatabaseReader,
  {
    camping,
    arrival,
    venue,
    overview,
    saleStart,
    ticketCategories,
  }: Pick<FestivalCandidate, EditionFactKind>,
) {
  const models = tx.orm.public;
  if (camping)
    return models.EditionCampingFact.where({ editionId: camping.editionId })
      .where((row) => row.field.in(camping.facts.map((fact) => fact.field)))
      .orderBy((row) => row.field.asc())
      .all();
  if (arrival)
    return models.EditionArrivalFact.where({ editionId: arrival.editionId })
      .where((row) => row.kind.in(arrival.facts.map((fact) => fact.kind)))
      .orderBy((row) => row.kind.asc())
      .all();
  if (venue) return models.EditionVenue.where({ editionId: venue.editionId }).all();
  if (overview) return models.EditionOverview.where({ editionId: overview.editionId }).all();
  if (saleStart) return models.EditionSaleStart.where({ editionId: saleStart.editionId }).all();
  if (ticketCategories) return storedTicketCategories(tx, ticketCategories.editionId);
  return [];
}

/** Whether a check repeats approved facts exactly. Only then does it need no new decision. */
export async function renewsEditionFacts(tx: DatabaseReader, candidate: FestivalCandidate) {
  const { camping, arrival, venue, overview, saleStart, ticketCategories } = candidate;
  const rows: { checkedOn: string }[] = [
    ...(camping ? campingRows(camping) : []),
    ...(arrival ? arrivalRows(arrival) : []),
    ...(venue ? [venueRow(venue)] : []),
    ...(overview ? [overviewRow(overview)] : []),
    ...(saleStart ? [saleStartRow(saleStart)] : []),
    ...(ticketCategories ? [ticketCategoriesRow(ticketCategories)] : []),
  ];
  const stored: { checkedOn: string }[] = await storedEditionFacts(tx, candidate);
  return (
    rows.length > 0 &&
    rows.every((row) =>
      stored.some((prior) => prior.checkedOn <= row.checkedOn && holdsGuidance(prior, row)),
    )
  );
}

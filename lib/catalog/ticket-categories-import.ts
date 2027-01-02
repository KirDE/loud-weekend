import { z } from "zod";
import type { DatabaseReader } from "../database.ts";
import {
  approvedTicketOffers,
  ticketOffersDigest,
} from "../ingestion/ticket-offer-proposal-store.ts";
import { ticketOfferFields, ticketOfferProposalSchema } from "../domain/ticket-offer-review.ts";
import {
  readReviewedEdition,
  reviewedEditionShape,
  reviewedRowChange,
} from "./reviewed-edition.ts";

const { kind, status, price, days } = ticketOfferFields;
/** The reviewer sees and signs each text as one line. */
const oneLine = (text: z.ZodString) => text.regex(/^[^\p{Cc}]*$/u);
const label = oneLine(ticketOfferFields.label);
const excerpt = oneLine(ticketOfferFields.excerpt);
const saleDateText = oneLine(ticketOfferFields.saleDateText.unwrap());
const stockText = oneLine(ticketOfferFields.stockText.unwrap());

export const ticketCategoriesObservation = z.strictObject({
  ...reviewedEditionShape,
  facts: z
    .array(
      z
        .strictObject({
          /** Names the category within its kind, for example `friday`. It stays the same between checks. */
          key: z
            .string()
            .max(60)
            .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
          kind,
          label,
          status,
          price: price
            .unwrap()
            .extend({ fees: z.literal("included").optional() })
            .optional(),
          saleDateText: saleDateText.optional(),
          excerpt,
          days,
          stockText: stockText.optional(),
        })
        .refine(
          (fact) =>
            (fact.status === "available") === (fact.stockText !== undefined) &&
            fact.excerpt.includes(fact.stockText ?? "") &&
            (fact.kind !== "day_pass" || fact.days === undefined),
        ),
    )
    .min(1)
    .max(20),
});

export type TicketCategoriesObservation = z.infer<typeof ticketCategoriesObservation>;

/** The stored form of the categories. The time of the check belongs to the observation, not to them. */
function proposalOf(record: TicketCategoriesObservation, observedAt: string) {
  const { festivalSlug, editionYear, sourceUrl } = record;
  return ticketOfferProposalSchema.parse({
    festivalSlug,
    editionYear,
    sourceUrl,
    observedAt,
    offers: record.facts.map(({ key, price: observed, ...fact }) => ({
      ...fact,
      key: `${festivalSlug}-${editionYear}-${fact.kind}-${key}`,
      price: observed ? { ...observed, fees: observed.fees ?? "unknown" } : null,
      saleDateText: fact.saleDateText ?? null,
      sourceUrl,
      observedAt,
    })),
    warnings: [],
  });
}

type Proposal = z.infer<typeof ticketOfferProposalSchema>;
const guidanceOf = (editionId: string, { editionYear, sourceUrl, offers }: Proposal) => ({
  editionId,
  editionYear,
  sourceUrl,
  offers: offers.map(({ observedAt: _checked, ...offer }) => offer),
});

export const ticketCategoriesRow = (record: TicketCategoriesObservation) => ({
  ...guidanceOf(record.editionId, proposalOf(record, record.checkedOn + "T00:00:00.000Z")),
  checkedOn: record.checkedOn,
});

export async function storedTicketCategories(tx: DatabaseReader, editionId: string) {
  const approved = await approvedTicketOffers(tx, editionId);
  if (!approved) return [];
  const { proposal } = approved;
  return [{ ...guidanceOf(editionId, proposal), checkedOn: proposal.observedAt.slice(0, 10) }];
}

/**
 * Each check adds its own snapshot. A renewal keeps the reviewer and the time of the approval that it
 * repeats, so only a changed category counts as a change of the page.
 */
export async function publishTicketCategories(
  tx: DatabaseReader,
  record: TicketCategoriesObservation,
  { observedAt, actorId }: { observedAt: string; actorId?: string },
) {
  await readReviewedEdition(tx, record);
  const { editionId, sourceUrl } = record;
  const [stored] = await storedTicketCategories(tx, editionId);
  const prior = await approvedTicketOffers(tx, editionId);
  const changed = reviewedRowChange(stored, ticketCategoriesRow(record)) === "guidance";
  if (prior && prior.proposal.observedAt >= observedAt) {
    if (changed) throw new Error("The import cannot overwrite more recently reviewed categories");
    return false;
  }
  const approval = changed || !prior ? { actorId } : prior.approval;
  if (!approval.actorId) throw new Error("Changed ticket categories need a reviewer");
  const proposal = proposalOf(record, observedAt);
  const contentHash = ticketOffersDigest(proposal);
  const { TicketOfferProposalSnapshot, TicketOfferReviewDecision } = tx.orm.public;
  const { id: snapshotId } = await TicketOfferProposalSnapshot.select("id").create({
    editionId,
    sourceUrl,
    observedAt: new Date(observedAt),
    contentHash,
    parserVersion: "ticketCategories-guidance-v1",
    proposal,
  });
  await TicketOfferReviewDecision.create({
    ...approval,
    actorId: approval.actorId,
    snapshotId,
    contentHash,
    decision: "approve",
  });
  return changed;
}

/** Review-only source observations, NOT a catalog/publication or inventory API.
 * A tier can be sold out while another tier has not opened. Never collapse this
 * collection into Festival.ticketStatus. Prices are observed, not checkout totals.
 */
export type TicketOfferProposal = {
  key: string;
  kind: "full_pass" | "day_pass" | "standard_pass" | "camping" | "vip";
  label: string;
  status: "available" | "sold_out" | "not_on_sale" | "unknown";
  price: { amountMinor: number; currency: string; fees: "unknown" | "included" } | null;
  // Unqualified source prose (e.g. no year/time zone) is not a timestamp.
  saleDateText: string | null;
  sourceUrl: string;
  observedAt: string;
  excerpt: string;
  // Length of the pass, only as the source states it. A day ticket has none.
  days?: number;
  // The words in the excerpt that put this category on ordinary sale. Only "available" has them.
  stockText?: string;
};
type PublicResaleLink = { url: string; sourceUrl: string; observedAt: string };
export type TicketOfferProposalBatch = {
  festivalSlug: string;
  editionYear: number;
  sourceUrl: string;
  observedAt: string;
  offers: TicketOfferProposal[];
  warnings: string[];
  resale?: PublicResaleLink & { officeHash: string; pageHash: string };
};

/**
 * How long approved categories stay on the page after their observation. The source is read daily, so one
 * missed check does not remove them.
 */
export const TICKET_OFFER_MAX_AGE_MS = 48 * 3_600_000;

/** Public approved projection: no review IDs, actor, hash or internal excerpts. */
export type PublicTicketOffers = {
  editionYear: number;
  sourceUrl: string;
  observedAt: string;
  resale?: PublicResaleLink;
  offers: Pick<
    TicketOfferProposal,
    "key" | "kind" | "label" | "status" | "price" | "saleDateText" | "days"
  >[];
};

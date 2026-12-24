import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { lifecycleProposalSchema } from "../../lib/domain/edition-lifecycle-review.ts";
import type { TicketOfferProposal } from "../../lib/domain/ticket-offer-proposal.ts";
import { ticketOfferProposalSchema } from "../../lib/domain/ticket-offer-review.ts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type OfferInput = {
  festivalSlug: string;
  editionYear: number;
  sourceUrl: string;
  observedAt?: string;
  amountMinor?: number;
  fullPassStatus?: "sold_out" | "not_on_sale" | "unknown";
  resaleUrl?: string;
  more?: Omit<TicketOfferProposal, "sourceUrl" | "observedAt">[];
};

/** One sold pass and one unopened pass, as an earlier collector stored them. */
export function ticketOfferProposal({
  festivalSlug,
  editionYear,
  sourceUrl,
  observedAt = new Date().toISOString(),
  amountMinor = 38900,
  fullPassStatus = "sold_out",
  resaleUrl,
  more = [],
}: OfferInput) {
  const shared = { sourceUrl, observedAt };
  const key = `${festivalSlug}-${editionYear}`;
  return ticketOfferProposalSchema.parse({
    festivalSlug,
    editionYear,
    ...shared,
    offers: [
      {
        key: `${key}-full_pass`,
        kind: "full_pass",
        label: "Full pass",
        status: fullPassStatus,
        price: { amountMinor, currency: "EUR", fees: "unknown" },
        saleDateText: null,
        ...shared,
        excerpt: "Full pass",
      },
      {
        key: `${key}-day_pass`,
        kind: "day_pass",
        label: "Day pass",
        status: "not_on_sale",
        price: null,
        saleDateText: null,
        ...shared,
        excerpt: "Day pass",
      },
      ...more.map((offer) => ({ ...offer, ...shared })),
    ],
    warnings: [],
    ...(resaleUrl && {
      resale: {
        url: resaleUrl,
        sourceUrl,
        observedAt,
        officeHash: digest("office"),
        pageHash: digest("resale"),
      },
    }),
  });
}

type StoreInput = { editionId: string; observedAt?: string };

async function target(db: PrismaClient, editionId: string) {
  const { year, festival } = await db.festivalEdition.findUniqueOrThrow({
    where: { id: editionId },
    include: { festival: true },
  });
  return { festivalSlug: festival.slug, editionYear: year, sourceUrl: festival.officialUrl };
}

export async function storeTicketOffers(
  db: PrismaClient,
  { editionId, ...input }: StoreInput & Partial<OfferInput>,
) {
  const proposal = ticketOfferProposal({ ...(await target(db, editionId)), ...input });
  return db.ticketOfferProposalSnapshot.create({
    data: {
      editionId,
      sourceUrl: proposal.sourceUrl,
      observedAt: proposal.observedAt,
      contentHash: digest(proposal),
      parserVersion: "earlier-collector-v1",
      proposal,
    },
  });
}

export async function storeEditionLifecycle(
  db: PrismaClient,
  { editionId, observedAt = new Date().toISOString() }: StoreInput,
) {
  const edition = await target(db, editionId);
  const proposal = lifecycleProposalSchema.parse({
    ...edition,
    lifecycle: "hiatus",
    announcedReturnYear: edition.editionYear + 1,
    alternativeEvent: "under_consideration",
    observedAt,
    excerpt: "The festival pauses for one edition.",
  });
  const { sourceUrl } = proposal;
  const parserVersion = "earlier-collector-v1";
  const proof = { sourceUrl, finalUrl: sourceUrl, httpStatus: 200 };
  return db.editionLifecycleProposalSnapshot.create({
    data: {
      editionId,
      ...proof,
      observedAt,
      parserVersion,
      contentHash: digest({ editionId, parserVersion, ...proof, proposal }),
      proposal,
    },
  });
}

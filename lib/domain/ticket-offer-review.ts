import { z } from "zod";
const sourceUrl = z.url({ protocol: /^https$/ });
const iso = z.string().datetime({ precision: 3 });
const offer = z
  .object({
    key: z.string(),
    kind: z.enum(["full_pass", "day_pass", "standard_pass"]),
    label: z.string().min(1).max(80),
    status: z.enum(["sold_out", "not_on_sale", "unknown"]),
    price: z
      .object({
        amountMinor: z.number().int().min(0).max(9_999_999),
        currency: z.literal("EUR"),
        fees: z.literal("unknown"),
      })
      .strict()
      .nullable(),
    saleDateText: z.string().min(1).max(120).nullable(),
    sourceUrl,
    observedAt: iso,
    excerpt: z.string().min(1).max(500),
  })
  .strict();
export const ticketOfferProposalSchema = z
  .object({
    festivalSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    editionYear: z.number().int().min(2000).max(2100),
    sourceUrl,
    observedAt: iso,
    offers: z.array(offer).min(1).max(2),
    warnings: z.array(z.string()).length(0),
    // Keep this optional and last so pre-resale snapshot digests stay identical.
    resale: z
      .object({
        url: sourceUrl,
        sourceUrl,
        observedAt: iso,
        officeHash: z.string().regex(/^[a-f0-9]{64}$/),
        pageHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((batch, ctx) => {
    const kinds = new Set(batch.offers.map((o) => o.kind));
    const validKinds =
      batch.festivalSlug === "rock-imperium"
        ? batch.offers.length === 1 &&
          kinds.has("standard_pass") &&
          batch.offers[0].status === "unknown" &&
          batch.offers[0].price !== null &&
          batch.offers[0].saleDateText === null
        : batch.festivalSlug === "hellfest" &&
          batch.offers.length === 2 &&
          kinds.has("full_pass") &&
          kinds.has("day_pass");
    const resaleDelay = batch.resale
      ? Date.parse(batch.resale.observedAt) - Date.parse(batch.observedAt)
      : 0;
    if (
      !validKinds ||
      (batch.resale &&
        (batch.festivalSlug !== "hellfest" || !(resaleDelay >= 0 && resaleDelay <= 60_000))) ||
      new Date(batch.observedAt).toISOString() !== batch.observedAt ||
      batch.offers.some(
        (o) =>
          o.sourceUrl !== batch.sourceUrl ||
          o.observedAt !== batch.observedAt ||
          o.key !== `${batch.festivalSlug}-${batch.editionYear}-${o.kind}`,
      )
    ) {
      ctx.addIssue({ code: "custom", message: "Tier identity/time mismatch" });
    }
  });

export const ticketOfferReviewSchema = z
  .object({
    id: z.string().min(1),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
    reviewState: z.enum(["pending", "approved", "rejected"]),
    proposal: ticketOfferProposalSchema,
  })
  .strict();
export type TicketOfferReview = z.infer<typeof ticketOfferReviewSchema>;

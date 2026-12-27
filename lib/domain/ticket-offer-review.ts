import { z } from "zod";
import { isCurrency } from "./currency.ts";
const sourceUrl = z.url({ protocol: /^https$/ });
const iso = z.string().datetime({ precision: 3 });
export const ticketOfferFields = z
  .object({
    key: z.string().max(200),
    kind: z.enum(["full_pass", "day_pass", "standard_pass", "camping", "vip"]),
    label: z.string().min(1).max(80),
    status: z.enum(["available", "sold_out", "not_on_sale", "unknown"]),
    price: z
      .object({
        amountMinor: z.number().int().min(0).max(999_999_999),
        currency: z.string().refine(isCurrency),
        // "included" only when the source says that the price contains its ticket fees.
        fees: z.enum(["unknown", "included"]),
      })
      .strict()
      .nullable(),
    saleDateText: z.string().min(1).max(120).nullable(),
    sourceUrl,
    observedAt: iso,
    excerpt: z.string().min(1).max(500),
    // Keep later fields optional and last so earlier snapshot digests stay identical.
    days: z.number().int().min(1).max(60).optional(),
    stockText: z.string().min(1).max(120).optional(),
  })
  .strict().shape;
const offer = z.strictObject(ticketOfferFields);
export const ticketOfferProposalSchema = z
  .object({
    festivalSlug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    editionYear: z.number().int().min(2000).max(2100),
    sourceUrl,
    observedAt: iso,
    offers: z.array(offer).min(1).max(20),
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
    const kindKey = (kind: string) => `${batch.festivalSlug}-${batch.editionYear}-${kind}`;
    const resaleDelay = batch.resale
      ? Date.parse(batch.resale.observedAt) - Date.parse(batch.observedAt)
      : 0;
    if (
      new Set(batch.offers.map((o) => o.key)).size !== batch.offers.length ||
      !(resaleDelay >= 0 && resaleDelay <= 60_000) ||
      new Date(batch.observedAt).toISOString() !== batch.observedAt ||
      batch.offers.some(
        (o) =>
          o.sourceUrl !== batch.sourceUrl ||
          o.observedAt !== batch.observedAt ||
          !o.key.startsWith(kindKey(o.kind)) ||
          !/^(?:-[a-z0-9]+)*$/.test(o.key.slice(kindKey(o.kind).length)) ||
          (o.kind === "day_pass" && o.days !== undefined) ||
          (o.status === "available") !== (o.stockText !== undefined) ||
          !o.excerpt.includes(o.stockText ?? ""),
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

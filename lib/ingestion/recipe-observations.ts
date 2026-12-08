import { z } from "zod";

export const RECIPE_OBSERVATION_VERSION = 1 as const;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const text = z.string().trim().min(1).max(500);
const year = z.number().int().min(1900).max(9999);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const observationEvidence = z.strictObject({
  stepId: id,
  // Both locators are within this capture and its declared section.
  section: text,
  valueLocation: text,
  editionLocation: text,
  observedYears: z.array(year).max(12),
  rawValue: z
    .string()
    .max(500)
    .refine((value) => value.trim().length > 0, "Raw evidence must not be blank")
    .optional(),
});

const artistIdentity = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("resolved"), artistId: id }),
  z.strictObject({ status: z.literal("unresolved") }),
  z.strictObject({
    status: z.literal("ambiguous"),
    candidateIds: z
      .array(id)
      .min(2)
      .max(20)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate ambiguous artist candidate ID"),
  }),
]);

/** Runtime-resolved IANA identity for comparison; observations retain the source spelling. */
export function recipeTimeZoneIdentity(value: string): string | undefined {
  if (/^[+-]/.test(value)) return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

const dateInterval = z
  .strictObject({
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    timeZone: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => recipeTimeZoneIdentity(value) !== undefined),
  })
  .refine(({ startDate, endDate }) => startDate <= endDate, "End date precedes start date");

const product = {
  namespace: id,
  productId: id,
  scope: z.enum(["ordinaryAdmission", "ancillary"]),
};

const observation = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("artist"),
    assertion: z.enum(["announced", "withdrawn"]),
    value: z.strictObject({
      billingText: text,
      identity: artistIdentity,
      billingClaim: z.enum(["headliner", "support", "unspecified"]),
    }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("rosterSnapshot"),
    value: z.strictObject({ memberBillingTexts: z.array(text).min(1).max(2000) }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("dates"),
    value: dateInterval,
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("venue"),
    value: z.strictObject({
      name: text,
      address: text.optional(),
      coordinates: z
        .strictObject({
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
        })
        .optional(),
    }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("offer"),
    value: z
      .strictObject({
        ...product,
        price: z
          .strictObject({
            amountMinor: z.number().int().nonnegative(),
            currency: z.string().regex(/^[A-Z]{3}$/),
          })
          .optional(),
        onSaleAt: z.iso.datetime({ offset: true }).optional(),
      })
      .refine(({ price, onSaleAt }) => price !== undefined || onSaleAt !== undefined, {
        message: "Offer requires observed price or on-sale time",
      }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("productStock"),
    value: z.strictObject({
      ...product,
      stock: z.enum(["available", "soldOut"]),
    }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("organizer"),
    value: z.strictObject({ name: text }),
    evidence: observationEvidence,
  }),
  z.strictObject({
    kind: z.literal("editionCancellation"),
    value: z.strictObject({}),
    evidence: observationEvidence,
  }),
]);

const captureSchema = z.strictObject({
  captureId: id,
  documentSha256: sha256,
  observedAt: z.iso.datetime(),
});

const stepContext = { stepId: id, required: z.boolean() };
const step = z.discriminatedUnion("outcome", [
  z.strictObject({
    ...stepContext,
    outcome: z.literal("collected"),
    capture: captureSchema,
  }),
  z.strictObject({
    ...stepContext,
    outcome: z.enum(["failed", "incomplete", "notAttempted"]),
  }),
]);

export const recipeObservationBatchSchema = z
  .strictObject({
    version: z.literal(RECIPE_OBSERVATION_VERSION),
    context: z.strictObject({
      sourceId: id,
      editionId: id,
      expectedYear: year,
      bindingRevisionId: id,
      recipeRevisionId: id,
      engineVersion: id,
    }),
    steps: z.array(step).min(1).max(64),
    observations: z.array(observation).max(2000),
  })
  .superRefine(({ steps, observations }, ctx) => {
    if (!steps.some(({ required }) => required)) {
      ctx.addIssue({ code: "custom", path: ["steps"], message: "At least one required step" });
    }
    const outcomes = new Map(steps.map((step) => [step.stepId, step.outcome]));
    if (outcomes.size !== steps.length) {
      ctx.addIssue({ code: "custom", path: ["steps"], message: "Duplicate step ID" });
    }
    const captures = new Map<string, z.infer<typeof captureSchema>>();
    for (const [index, step] of steps.entries()) {
      if (step.outcome !== "collected") continue;
      const { capture } = step;
      const prior = captures.get(capture.captureId);
      if (!prior) captures.set(capture.captureId, capture);
      else if (
        prior.documentSha256 !== capture.documentSha256 ||
        prior.observedAt !== capture.observedAt
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", index, "capture"],
          message: "Conflicting metadata for capture ID",
        });
      }
    }
    for (const [index, item] of observations.entries()) {
      if (outcomes.get(item.evidence.stepId) !== "collected") {
        ctx.addIssue({
          code: "custom",
          path: ["observations", index, "evidence", "stepId"],
          message: "Observation must reference a collected capture",
        });
      }
    }
  });

export type RecipeObservationBatch = z.infer<typeof recipeObservationBatchSchema>;
export type RecipeObservation = RecipeObservationBatch["observations"][number];

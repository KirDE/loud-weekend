import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { FestivalCandidate } from "../types.ts";
import { captureIdentity, programPage, captureTimestamp } from "../recipes/capture.ts";
import { readProgramEntryWitness, RecipeReplayError } from "../recipes/replay.ts";
import { MAX_FIELD_VALUES, type ImporterRecipe, type RecipeBinding } from "../recipes/schema.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

const isoDate = z.iso.date();
const editionYear = z.int().min(2000).max(2099);
const fields = ["startDate", "endDate", "lineup", "status"] as const;
const fieldEvidence = z.strictObject({
  field: z.enum(fields),
  sourceUrl: captureIdentity.shape.url,
  observedAt: captureTimestamp,
  excerpt: z.string().max(500).optional(),
});
const fieldYears = z.array(editionYear).min(1).max(2);
const cardLineupCandidate = z.strictObject({
  schemaVersion: z.literal(1),
  festivalSlug: z.string().min(1).max(100),
  sourceUrl: captureIdentity.shape.url,
  fetchedAt: captureTimestamp,
  warnings: z.tuple([]),
  evidence: z.array(fieldEvidence).length(fields.length),
  observedEditionYears: z.tuple([editionYear]),
  fieldEditionYears: z
    .strictObject({
      startDate: fieldYears,
      endDate: fieldYears,
      lineup: fieldYears,
      status: fieldYears,
    })
    .optional(),
  startDate: isoDate,
  endDate: isoDate,
  lineup: z.array(z.string().min(1).max(100)).min(1).max(MAX_FIELD_VALUES),
  // The legacy candidate's scope qualifier cannot update the catalogue status.
  status: z.literal("partial"),
  artistListMode: z.literal("additive"),
  lineupScope: z.literal("announcement"),
}) satisfies z.ZodType<FestivalCandidate>;

const locators = z
  .strictObject({
    section: programEvidenceLocator.optional(),
    editionSelector: programEvidenceLocator.optional(),
    groupSelector: programEvidenceLocator.optional(),
    slotSelector: programEvidenceLocator.optional(),
    labelSelector: programEvidenceLocator.optional(),
    dateSelector: programEvidenceLocator.optional(),
  })
  .refine((value) => Object.keys(value).length > 0);

const proposal = z.strictObject({
  candidate: cardLineupCandidate,
  sourceProof: z.strictObject({
    document: z.literal("entry"),
    interval: z.strictObject({ startDate: isoDate, endDate: isoDate }),
    locators: locators.optional(),
  }),
});

export const programCardWitnessRef = z.strictObject({
  revision: z.int().positive(),
  pairSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ProgramCardWitnessRef = z.infer<typeof programCardWitnessRef>;
export type ProgramCardPair = { binding: RecipeBinding; recipe: ImporterRecipe };
export type ProgramCardLineupAuthority = {
  sourceUrl: string;
  festivalSlug: string;
  editionYear: number;
  allowedFields: readonly ["lineup"];
  cardWitness: ProgramCardWitnessRef;
  cardPair: ProgramCardPair;
};

export function readProgramCardLineupProposal(value: unknown) {
  const decoded = proposal.safeParse(value);
  return decoded.success ? decoded.data : undefined;
}

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

/** Reuse the selected card evidence reader to verify the program's order and interval. */
export function verifyProgramCardLineupEvidence(
  value: unknown,
  { stepId, ...capture }: RecipeProgramDocument,
  authority: ProgramCardLineupAuthority,
) {
  const parsed = readProgramCardLineupProposal(value);
  if (!parsed) return blocked("programCandidateOutOfScope");
  const { candidate, sourceProof } = parsed;
  const { sourceUrl, festivalSlug, editionYear, cardPair } = authority;
  const { binding, recipe } = cardPair;
  const { observedAt, url, format } = capture;
  if (
    !programPage.safeParse(capture).success ||
    format !== "html" ||
    stepId !== sourceProof.document ||
    url !== sourceUrl ||
    candidate.sourceUrl !== url ||
    candidate.fetchedAt !== observedAt ||
    candidate.festivalSlug !== festivalSlug ||
    candidate.observedEditionYears[0] !== editionYear ||
    candidate.evidence.some((item) => item.sourceUrl !== url || item.observedAt !== observedAt) ||
    new Set(candidate.evidence.map(({ field }) => field)).size !== fields.length ||
    Object.values(candidate.fieldEditionYears ?? {}).some((years) =>
      years.some((year) => year !== editionYear),
    )
  )
    return blocked("programCaptureMismatch");
  const [step] = recipe.steps;
  const {
    lineupCardInterval,
    edition,
    fields: { lineup },
  } = step;
  if (!lineupCardInterval || edition.kind !== "html" || lineup?.kind !== "html")
    return blocked("programLineupUnproven");
  const supplied = sourceProof.locators;
  const stepWithWitness = supplied && {
    ...step,
    section: supplied.section ?? step.section,
    edition: { ...edition, selector: supplied.editionSelector ?? edition.selector },
    fields: { lineup: { ...lineup, selector: supplied.slotSelector ?? lineup.selector } },
    lineupCardInterval: {
      ...lineupCardInterval,
      groupSelector: supplied.groupSelector ?? lineupCardInterval.groupSelector,
      labelSelector: supplied.labelSelector ?? lineupCardInterval.labelSelector,
      dateSelector: supplied.dateSelector ?? lineupCardInterval.dateSelector,
    },
  };
  let replay;
  try {
    replay = readProgramEntryWitness(
      binding,
      stepWithWitness ? { ...recipe, steps: [stepWithWitness] } : recipe,
      [capture],
      { kind: "cards", approvedStep: supplied ? step : undefined },
    );
  } catch (error) {
    if (!(error instanceof RecipeReplayError)) throw error;
    return blocked("programLineupUnproven");
  }
  const observation = replay.observations.lineup;
  const { startDate, endDate } = sourceProof.interval;
  if (
    !observation?.interval ||
    observation.interval.startDate !== startDate ||
    observation.interval.endDate !== endDate ||
    candidate.startDate !== startDate ||
    candidate.endDate !== endDate ||
    !isDeepStrictEqual(observation.value, candidate.lineup)
  )
    return blocked("programLineupUnproven");
  return { status: "verified" as const, observation, locatorOverride: supplied?.dateSelector };
}

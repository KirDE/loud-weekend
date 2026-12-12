import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { campingSourceHost } from "../../catalog/camping-facts.ts";
import { campingObservation } from "../../catalog/camping-import.ts";
import { campingCandidate } from "../camping-candidate.ts";
import { captureInput } from "../recipes/capture.ts";
import type { RecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import type { ProgramCandidateAuthority } from "./candidate-result.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "./protocol.ts";

export const campingAuthority = campingObservation
  .pick({ editionId: true, city: true, countryCode: true, organizerHost: true })
  .extend({ sha256: z.hash("sha256") });
const proposed = z.strictObject({
  status: z.literal("parsed"),
  facts: campingObservation.shape.facts,
});
const confirmed = proposed.extend({ editionYear: z.int() });
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;

/** Source programs supply only facts. All identity, clocks and evidence come from the approved capture. */
export function verifyCampingEvidence(
  value: unknown,
  { stepId, ...capture }: RecipeProgramDocument,
  { sourceUrl, festivalSlug, editionYear, allowedFields }: ProgramCandidateAuthority,
  { sha256: _digest, ...scope }: z.infer<typeof campingAuthority>,
  baseline?: RecipeCatalogueContext | null,
  verification?: RecipeProgramResult,
) {
  if (
    allowedFields.length !== 1 ||
    allowedFields[0] !== "camping" ||
    baseline?.version !== 5 ||
    baseline.editionId !== scope.editionId ||
    baseline.city !== scope.city ||
    baseline.year !== editionYear ||
    capture.url !== sourceUrl ||
    !capture.body.trim() ||
    campingSourceHost(sourceUrl) !== scope.organizerHost ||
    stepId !== "entry" ||
    capture.format !== "html" ||
    !captureInput.safeParse(capture).success ||
    verification?.status !== "parsed"
  )
    return blocked;
  const parser = proposed.safeParse(value);
  const witness = confirmed.safeParse(verification.value);
  if (
    !parser.success ||
    !witness.success ||
    witness.data.editionYear !== editionYear ||
    !isDeepStrictEqual(parser.data.facts, witness.data.facts)
  )
    return blocked;
  const { facts } = parser.data;
  if (
    new Set(facts.map((fact) => fact.field)).size !== facts.length ||
    facts.some(
      (fact) =>
        fact.field === "arrival" &&
        (!fact.earliestDate.startsWith(editionYear + "-") ||
          (baseline.endDate && fact.earliestDate > baseline.endDate)),
    )
  )
    return blocked;
  const candidate = campingCandidate(
    {
      ...scope,
      sourceUrl,
      festivalSlug,
      editionYear,
      checkedOn: capture.observedAt.slice(0, 10),
      facts,
    },
    capture.body,
    capture.observedAt,
  );
  return {
    status: "verified" as const,
    candidate,
    fields: ["camping" as const],
    verifiedEvidence: candidate.evidence,
    catalogueTitleInterval: undefined,
  };
}

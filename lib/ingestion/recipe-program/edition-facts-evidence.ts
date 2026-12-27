import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { officialSiteHost } from "../../official-site.ts";
import { arrivalObservation } from "../../catalog/arrival-import.ts";
import { campingObservation } from "../../catalog/camping-import.ts";
import { overviewObservation } from "../../catalog/overview-import.ts";
import { reviewedEditionShape } from "../../catalog/reviewed-edition.ts";
import { saleStartObservation } from "../../catalog/sale-start-import.ts";
import { ticketCategoriesObservation } from "../../catalog/ticket-categories-import.ts";
import { venueObservation } from "../../catalog/venue-import.ts";
import { editionFactsCandidate, type EditionFactKind } from "../edition-facts.ts";
import { programPage } from "../recipes/capture.ts";
import type { RecipeCatalogueContext } from "../recipes/catalogue-context.ts";
import type { ProgramCandidateAuthority } from "./candidate-result.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "./protocol.ts";

const { editionId, city, countryCode, organizerHost } = reviewedEditionShape;
export const editionFactsAuthority = z.strictObject({
  editionId,
  city,
  countryCode,
  organizerHost,
  sha256: z.hash("sha256"),
});
const factSchemas = {
  camping: campingObservation.shape.facts,
  arrival: arrivalObservation.shape.facts,
  venue: venueObservation.shape.facts,
  overview: overviewObservation.shape.facts,
  saleStart: saleStartObservation.shape.facts,
  ticketCategories: ticketCategoriesObservation.shape.facts,
};
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;

/** Source programs supply only facts. All identity, clocks and evidence come from the approved capture. */
export function verifyEditionFactsEvidence(
  kind: EditionFactKind,
  value: unknown,
  { stepId, ...capture }: RecipeProgramDocument,
  { sourceUrl, festivalSlug, editionYear }: ProgramCandidateAuthority,
  { sha256: _digest, ...scope }: z.infer<typeof editionFactsAuthority>,
  baseline?: RecipeCatalogueContext | null,
  verification?: RecipeProgramResult,
) {
  if (
    baseline?.version !== 5 ||
    baseline.editionId !== scope.editionId ||
    baseline.city !== scope.city ||
    baseline.year !== editionYear ||
    capture.url !== sourceUrl ||
    !capture.body.trim() ||
    officialSiteHost(sourceUrl) !== scope.organizerHost ||
    stepId !== "entry" ||
    capture.format !== "html" ||
    !programPage.safeParse(capture).success ||
    verification?.status !== "parsed"
  )
    return blocked;
  const proposed = z.strictObject({ status: z.literal("parsed"), facts: factSchemas[kind] });
  const parser = proposed.safeParse(value);
  const witness = proposed.extend({ editionYear: z.int() }).safeParse(verification.value);
  if (
    !parser.success ||
    !witness.success ||
    witness.data.editionYear !== editionYear ||
    !isDeepStrictEqual(parser.data.facts, witness.data.facts)
  )
    return blocked;
  const { facts } = parser.data;
  const names = facts.map((fact) => {
    if ("key" in fact) return `${fact.kind} ${fact.key}`;
    return "kind" in fact ? fact.kind : "field" in fact ? fact.field : kind;
  });
  if (
    new Set(names).size !== facts.length ||
    facts.some(
      (fact) =>
        "earliestDate" in fact &&
        (!fact.earliestDate.startsWith(editionYear + "-") ||
          (baseline.endDate && fact.earliestDate > baseline.endDate)),
    ) ||
    // A sale of this edition cannot open after it.
    facts.some(
      (fact) =>
        "opensOn" in fact &&
        (fact.opensOn > editionYear + "-12-31" ||
          (baseline.endDate && fact.opensOn > baseline.endDate)),
    )
  )
    return blocked;
  const candidate = editionFactsCandidate(
    kind,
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
    fields: [kind],
    verifiedEvidence: candidate.evidence,
    catalogueTitleInterval: undefined,
  };
}

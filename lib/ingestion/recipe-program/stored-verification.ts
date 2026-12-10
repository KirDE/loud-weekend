import { isDeepStrictEqual } from "node:util";
import { load } from "cheerio";
import { z } from "zod";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { sha256Text } from "../recipes/capture.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  copyVisibleDescendants,
  hasCurrentLineupEdition,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
  nonCreditMarkup,
  readLineupRegion,
} from "./candidate-edition-witness.ts";
import { readProgramCandidate, type ProgramCandidateAuthority } from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "./protocol.ts";

export const storedVerificationAuthority = z.strictObject({
  sha256: z.hash("sha256"),
  reviewOnly: z.literal(true).optional(),
});

const fields = z.enum(["startDate", "endDate", "headliners", "lineup", "status"]);
const location = z.strictObject({
  role: z.literal("entry"),
  selector: programEvidenceLocator,
  text: z.string().min(1).max(2000),
});
const report = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("withheld") }),
  z.strictObject({
    status: z.literal("confirmed"),
    editionYear: z.int().min(2000).max(2099),
    scope: programEvidenceLocator,
    edition: location,
    claims: z
      .array(z.strictObject({ field: fields, value: z.json(), witness: location }))
      .max(fields.options.length),
    artistListMode: z.literal("additive").optional(),
    lineupScope: z.literal("announcement").optional(),
  }),
]);
const blocked = { status: "blocked", reason: "programCandidateEvidenceUnproven" } as const;

export function coversStoredVerification(
  allowedFields: ProgramCandidateAuthority["allowedFields"],
) {
  return (
    allowedFields.includes("startDate") &&
    allowedFields.includes("endDate") &&
    allowedFields.every((field) => fields.safeParse(field).success)
  );
}

function observeLocations(
  document: RecipeProgramDocument,
  proof: Extract<z.infer<typeof report>, { status: "confirmed" }>,
) {
  const html = load(document.body);
  const scope = readLineupRegion(html, proof.scope);
  const canonical = html('link[rel~="canonical" i]');
  const href = canonical.attr("href");
  const origin = URL.parse(document.url)?.origin;
  if (
    !scope ||
    scope.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
    html("base[href]").length ||
    canonical.length !== 1 ||
    !canonical.parent().is("head") ||
    (href !== document.url && !(origin && href === origin && document.url === origin + "/"))
  )
    return;
  const normalized = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();
  const matches = ({ selector, text }: z.infer<typeof location>) =>
    scope.find(selector).filter((_, node) => {
      const current = html(node);
      const excluded = nonCreditMarkup + ", details:not([open])";
      if (!admissionVisible(html, current) || current.closest(excluded).length) return false;
      const visible = copyVisibleDescendants(html, current);
      visible.find(excluded).remove();
      return normalized(renderedTicketText(visible)) === normalized(text);
    });
  const located = [proof.edition, ...proof.claims.map(({ witness }) => witness)].map(matches);
  if (
    !new RegExp(`\\b${proof.editionYear}\\b`, "u").test(proof.edition.text) ||
    located.some((node) => node.length !== 1) ||
    !hasCurrentLineupEdition(
      html,
      scope,
      new Set(located.flatMap((node) => node.toArray())),
      proof.editionYear,
    )
  )
    return;
  return true;
}

/** Project independently matched facts using only the actual document's provenance. */
export function verifyStoredCandidate(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramCandidateAuthority,
  verification: RecipeProgramResult | undefined,
) {
  if (
    verification?.status !== "parsed" ||
    document.stepId !== "entry" ||
    document.format !== "html" ||
    !coversStoredVerification(authority.allowedFields)
  )
    return blocked;
  const verified = report.safeParse(verification.value);
  if (!verified.success) return blocked;
  const decoded = readProgramCandidate(value, document, authority);
  if (decoded.status === "blocked") return blocked;
  const { candidate } = decoded;
  const proof = verified.data;
  if (proof.status === "withheld") {
    const { festivalSlug, sourceUrl, fetchedAt, schemaVersion } = candidate;
    return {
      status: "diagnostic" as const,
      candidate: {
        schemaVersion,
        festivalSlug,
        sourceUrl,
        fetchedAt,
        evidence: [],
        observedEditionYears: [],
        warnings: [
          ...new Set([...candidate.warnings, "Reviewed source verification withheld facts"]),
        ],
      },
    };
  }
  if (
    decoded.status !== "decoded" ||
    proof.editionYear !== authority.editionYear ||
    proof.artistListMode !== candidate.artistListMode ||
    proof.lineupScope !== candidate.lineupScope ||
    !candidate.startDate ||
    !candidate.endDate ||
    proof.claims.length !== decoded.fields.length ||
    candidate.evidence.length !== decoded.fields.length ||
    new Set(proof.claims.map(({ field }) => field)).size !== decoded.fields.length ||
    proof.claims.some(
      ({ field, value }) =>
        !decoded.fields.includes(field) || !isDeepStrictEqual(candidate[field], value),
    ) ||
    !observeLocations(document, proof)
  )
    return blocked;
  const contentHash = sha256Text(document.body);
  return {
    status: "verified" as const,
    candidate,
    fields: decoded.fields,
    catalogueTitleInterval: undefined,
    verifiedEvidence: proof.claims.map(({ field, witness }) => ({
      field,
      sourceUrl: document.url,
      observedAt: document.observedAt,
      contentHash,
      excerpt: witness.text,
      adapter: "recipe-program",
    })),
  };
}

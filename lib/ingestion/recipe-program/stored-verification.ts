import { isDeepStrictEqual } from "node:util";
import { load } from "cheerio";
import { z } from "zod";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { sha256Text } from "../recipes/capture.ts";
import { requiredProgramHtmlChild } from "../recipes/program-captures.ts";
import type { RecipeBinding } from "../recipes/schema.ts";
import type { FestivalCandidate, FieldEvidence } from "../types.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  copyVisibleDescendants,
  hasCurrentLineupEdition,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
  nonCreditMarkup,
  readLineupRegion,
} from "./candidate-edition-witness.ts";
import {
  programCandidateField,
  readProgramCandidate,
  type ProgramCandidateAuthority,
} from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "./protocol.ts";

export const storedVerificationAuthority = z
  .strictObject({
    sha256: z.hash("sha256"),
    reviewOnly: z.literal(true).optional(),
    reviewRosterAdditions: z.literal(true).optional(),
    documentRoles: z
      .partialRecord(
        z.enum([
          "startDate",
          "endDate",
          "headliners",
          "lineup",
          "status",
          "ticketsUrl",
          "ticketStatus",
        ]),
        z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
      )
      .optional(),
  })
  .refine(
    ({ reviewOnly, reviewRosterAdditions, documentRoles }) =>
      !reviewRosterAdditions || (reviewOnly && !documentRoles),
  );
type StoredVerificationAuthority = z.infer<typeof storedVerificationAuthority>;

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
const wrongCapture = { status: "blocked", reason: "programCaptureMismatch" } as const;
const role = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
const requiredFields = z.enum([...fields.options, "ticketsUrl", "ticketStatus"]);
const roleReport = z.strictObject({
  status: z.literal("confirmed"),
  editionYear: z.int().min(2000).max(2099),
  documents: z.tuple([
    z.strictObject({
      role: z.literal("entry"),
      url: z.string().max(2048),
      observedAt: z.iso.datetime(),
    }),
    z.strictObject({ role, url: z.string().max(2048), observedAt: z.iso.datetime() }),
  ]),
  claims: z
    .array(
      z.strictObject({
        field: requiredFields,
        value: z.json(),
        role,
        excerpt: z.string().trim().min(1).max(2000),
      }),
    )
    .max(requiredFields.options.length),
  artistListMode: z.literal("additive").optional(),
  lineupScope: z.literal("announcement").optional(),
});
const rawCandidate = z.record(z.string(), z.unknown());
const fieldYears = z.partialRecord(programCandidateField, z.array(z.int()).min(1).max(8));

export function coversStoredVerification(
  allowedFields: ProgramCandidateAuthority["allowedFields"],
  documentRoles?: StoredVerificationAuthority["documentRoles"],
) {
  return (
    allowedFields.includes("startDate") &&
    allowedFields.includes("endDate") &&
    (documentRoles
      ? Object.keys(documentRoles).length === allowedFields.length &&
        allowedFields.every((field) => Object.hasOwn(documentRoles, field))
      : allowedFields.every((field) => fields.safeParse(field).success))
  );
}

export function matchesStoredVerificationRoles(
  binding: RecipeBinding,
  verification?: StoredVerificationAuthority,
) {
  const child = requiredProgramHtmlChild(binding);
  const roles = verification?.documentRoles;
  if (!roles) return !child;
  return (
    !!child &&
    roles.ticketsUrl === child.role &&
    roles.ticketStatus === child.role &&
    roles.startDate === "entry" &&
    roles.endDate === "entry" &&
    Object.values(roles).every((role) => role === "entry" || role === child.role)
  );
}

/** Match an independently reviewed verifier to a previously validated required HTML pair. */
export function verifyRoleBoundStoredCandidate(
  value: unknown,
  documents: [RecipeProgramDocument, RecipeProgramDocument],
  binding: RecipeBinding,
  authority: ProgramCandidateAuthority & {
    evidenceAuthority: { storedVerification: StoredVerificationAuthority };
  },
  verification: RecipeProgramResult | undefined,
) {
  const { storedVerification } = authority.evidenceAuthority;
  const roles = storedVerification.documentRoles;
  const child = requiredProgramHtmlChild(binding);
  const [entry, ticket] = documents;
  if (
    !roles ||
    !child ||
    !matchesStoredVerificationRoles(binding, storedVerification) ||
    !coversStoredVerification(authority.allowedFields, roles) ||
    entry.stepId !== "entry" ||
    entry.format !== "html" ||
    entry.url !== authority.sourceUrl ||
    binding.origin + binding.entryPath !== entry.url ||
    binding.editionYear !== authority.editionYear ||
    ticket.stepId !== child.role ||
    ticket.format !== "html" ||
    ticket.url !== binding.origin + child.targetPath ||
    ticket.observedAt < entry.observedAt
  )
    return wrongCapture;
  if (verification?.status !== "parsed") return blocked;
  const report = roleReport.safeParse(verification.value);
  const raw = rawCandidate.safeParse(value);
  if (!report.success || !raw.success) return blocked;
  const proof = report.data;
  if (
    proof.editionYear !== authority.editionYear ||
    proof.documents.some(({ role, url, observedAt }, index) => {
      const document = documents[index];
      return role !== document.stepId || url !== document.url || observedAt !== document.observedAt;
    })
  )
    return wrongCapture;
  const byRole = new Map(
    documents.map((doc) => [doc.stepId, { ...doc, contentHash: sha256Text(doc.body) }]),
  );
  const { ticketSupplement, fieldEditionYears, ...facts } = raw.data;
  const expectedSupplement = {
    sourceUrl: entry.url,
    ticketUrl: ticket.url,
    editionYear: authority.editionYear,
  };
  const hasAdmission = ticketSupplement !== undefined;
  if (
    hasAdmission
      ? !isDeepStrictEqual(ticketSupplement, expectedSupplement) ||
        facts.ticketsUrl !== ticket.url ||
        facts.ticketStatus !== "available"
      : facts.ticketsUrl !== undefined || facts.ticketStatus !== undefined
  )
    return wrongCapture;
  if (fieldEditionYears !== undefined) {
    const years = fieldYears.safeParse(fieldEditionYears);
    if (
      !years.success ||
      Object.values(years.data).some((years) =>
        years.some((year) => year !== authority.editionYear),
      )
    )
      return wrongCapture;
    facts.fieldEditionYears = Object.fromEntries(
      Object.entries(years.data).filter(([field]) => facts[field] !== undefined),
    );
  }
  const decoded = readProgramCandidate(facts, entry, authority, (evidence) => {
    const document = byRole.get(roles[evidence.field as keyof typeof roles] ?? "");
    return (
      !!document &&
      document.url === evidence.sourceUrl &&
      [document.observedAt, entry.observedAt].includes(evidence.observedAt) &&
      (evidence.contentHash === undefined || evidence.contentHash === document.contentHash)
    );
  });
  if (decoded.status !== "decoded") return blocked;
  const { candidate, fields: observedFields } = decoded;
  if (
    proof.artistListMode !== candidate.artistListMode ||
    proof.lineupScope !== candidate.lineupScope ||
    candidate.evidence.length !== observedFields.length ||
    proof.claims.length !== observedFields.length ||
    new Set(proof.claims.map(({ field }) => field)).size !== observedFields.length ||
    observedFields.length !== authority.allowedFields.length - (hasAdmission ? 0 : 2) ||
    (!hasAdmission && !candidate.warnings.length) ||
    proof.claims.some(
      ({ field, value, role }) =>
        !observedFields.includes(field) ||
        role !== roles[field] ||
        !isDeepStrictEqual(candidate[field], value),
    )
  )
    return blocked;
  const verifiedEvidence = proof.claims.map(({ field, role, excerpt }): FieldEvidence => {
    const document = byRole.get(role)!;
    return {
      field,
      sourceUrl: document.url,
      observedAt: document.observedAt,
      contentHash: document.contentHash,
      excerpt,
      adapter: "recipe-program",
    };
  });
  const retained: FestivalCandidate = {
    ...candidate,
    ...(hasAdmission && { ticketSupplement: expectedSupplement }),
  };
  return {
    status: "verified" as const,
    candidate: retained,
    fields: observedFields,
    catalogueTitleInterval: undefined,
    verifiedEvidence,
  };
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

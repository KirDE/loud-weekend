import { isDeepStrictEqual } from "node:util";
import type { AnyNode } from "domhandler";
import { z } from "zod";
import { artistOrthographyKey } from "../../catalog/artist-orthography.ts";
import { editionDateProblem } from "../../domain/edition-dates.ts";
import { admissionVisible } from "../recipes/admission-evidence.ts";
import { sha256Text } from "../recipes/capture.ts";
import {
  inventoryPlan,
  inventoryRoute,
  matchesInventoryDocument,
} from "../recipes/inventory-document.ts";
import {
  compactText,
  isInside,
  loadPage,
  nestsWithinLimit,
  withCompactText,
} from "../recipes/page-branches.ts";
import {
  parseProgramCapture,
  requiredProgramHtmlChild,
  ticketDocumentRoutes,
} from "../recipes/program-captures.ts";
import {
  chainedProgramHtmlTargetPath,
  discoverProgramHtmlChildren,
  matchesProgramHtmlTarget,
  programHtmlDiscovery,
  provesProgramHtmlDestination,
} from "../recipes/program-html-links.ts";
import {
  followProgramHtmlChild,
  optionalProgramHtml,
  MAX_FIELD_VALUES,
  recipeEntryFetchUrl,
  type recipeProgram,
  type RecipeBinding,
} from "../recipes/schema.ts";
import type { FestivalCandidate, FieldEvidence } from "../types.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import {
  copyVisibleDescendants,
  hasCurrentEditionMarkers,
  hasCurrentLineupEdition,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
  nonCreditMarkup,
  readLineupRegion,
} from "./candidate-edition-witness.ts";
import {
  programCandidateField,
  readProgramCandidate,
  undatedAnnouncementFields,
  type ProgramCandidateAuthority,
} from "./candidate-result.ts";
import { programEvidenceLocator } from "./evidence.ts";
import {
  announcesOnlyPause,
  pauseProposal,
  readPauseReports,
  type PauseWitness,
} from "./pause-evidence.ts";
import {
  programFailure,
  type RecipeProgramDocument,
  type RecipeProgramInput,
  type RecipeProgramResult,
} from "./protocol.ts";
import { recipeProgramDeadline, runnerForBinding, runRecipeProgram } from "./runner.ts";
import { pageFormat } from "../public-page-route.mjs";
import { MAX_SEQUENCE_PAGES } from "./protocol.ts";
import {
  contradictingNotice,
  soldOutReview,
  withoutContradictedTickets,
} from "./sold-out-notice.ts";

const requiredSubset = z
  .array(programCandidateField)
  .min(1)
  .max(programCandidateField.options.length)
  .refine((fields) => new Set(fields).size === fields.length);
const datedAnnouncementRoles = {
  startDate: "entry",
  endDate: "entry",
  lineup: "entry",
  status: "entry",
};
export const storedVerificationAuthority = z
  .strictObject({
    sha256: z.hash("sha256"),
    reviewOnly: z.literal(true).optional(),
    diagnosticOnly: z.literal(true).optional(),
    noAnnouncement: z.literal(true).optional(),
    /** Let the notice also propose a pause of its edition for the lifecycle review. */
    proposePause: z.literal(true).optional(),
    reviewRosterAdditions: z.literal(true).optional(),
    /** Hold added artists for review while the other verified facts publish normally. */
    reviewLineupChanges: z.literal(true).optional(),
    partialAnnouncement: z.literal(true).optional(),
    reviewArtistCreation: z.literal(true).optional(),
    completeCandidate: z
      .strictObject({
        requiredFields: requiredSubset,
        navigationFromEntry: z.literal(true).optional(),
        optionalHtml: z.literal(true).optional(),
        pageSequence: z.literal(true).optional(),
      })
      .optional(),
    documentRoles: z
      .partialRecord(programCandidateField, z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u))
      .optional(),
  })
  .refine(
    ({
      reviewOnly,
      diagnosticOnly,
      noAnnouncement,
      proposePause,
      reviewRosterAdditions,
      reviewLineupChanges,
      documentRoles,
      partialAnnouncement,
      reviewArtistCreation,
      completeCandidate,
    }) =>
      (!noAnnouncement || diagnosticOnly) &&
      (!proposePause || (diagnosticOnly && !noAnnouncement)) &&
      (!diagnosticOnly || (reviewOnly && !documentRoles && !reviewRosterAdditions)) &&
      (completeCandidate ? documentRoles && !partialAnnouncement : !documentRoles?.city) &&
      (!reviewArtistCreation || !!partialAnnouncement) &&
      (!reviewLineupChanges ||
        (!reviewOnly &&
          !partialAnnouncement &&
          (!documentRoles || Boolean(documentRoles.lineup || documentRoles.headliners)))) &&
      (!reviewRosterAdditions ||
        (reviewOnly &&
          (completeCandidate
            ? documentRoles &&
              undatedAnnouncementFields(completeCandidate.requiredFields) &&
              completeCandidate.requiredFields.length === Object.keys(documentRoles).length &&
              completeCandidate.requiredFields.every((field) => documentRoles[field]) &&
              new Set(Object.values(documentRoles)).size === 1
            : !documentRoles || isDeepStrictEqual(documentRoles, datedAnnouncementRoles)))) &&
      (!partialAnnouncement || (documentRoles && !reviewOnly && !reviewRosterAdditions)),
  );
type StoredVerificationAuthority = z.infer<typeof storedVerificationAuthority>;

export function isDirectDiagnosticEntry(binding: RecipeBinding) {
  return (
    !binding.pageSequence &&
    !binding.ticketSupplement &&
    !binding.entryFetchPath &&
    !binding.entryMaxBytes &&
    !binding.linkedHtml &&
    !binding.linkedHtmlChain &&
    !binding.linkedText
  );
}

/**
 * Independently verified dates and billing whose additions a signed decision may append.
 * The billing itself may be optional: without it there is nothing to append.
 */
export function reviewsPageSequenceRoster(verification?: StoredVerificationAuthority) {
  const complete = verification?.completeCandidate;
  const roles = verification?.documentRoles;
  return Boolean(
    (verification?.reviewLineupChanges || (verification?.reviewOnly && complete?.pageSequence)) &&
    complete?.requiredFields.includes("startDate") &&
    complete.requiredFields.includes("endDate") &&
    (roles?.lineup || roles?.headliners),
  );
}

export function reviewsDatedAnnouncement(verification?: StoredVerificationAuthority) {
  return Boolean(
    verification?.reviewRosterAdditions &&
    verification.documentRoles &&
    !verification.completeCandidate,
  );
}

export function reviewsUndatedAnnouncement(verification?: StoredVerificationAuthority) {
  return Boolean(verification?.reviewRosterAdditions && verification.completeCandidate);
}

export function matchesDatedAnnouncement(
  baseline: { startDate: string | null; endDate: string | null },
  candidate: FestivalCandidate,
) {
  return (
    !!candidate.startDate &&
    !!candidate.endDate &&
    candidate.startDate === baseline.startDate &&
    candidate.endDate === baseline.endDate &&
    candidate.status === "partial" &&
    candidate.observedEditionYears.length === 1 &&
    !candidate.warnings.length &&
    candidate.headliners === undefined &&
    !!candidate.lineup?.length &&
    candidate.artistListMode === "additive" &&
    candidate.lineupScope === "announcement"
  );
}

const fields = z.enum(["startDate", "endDate", "headliners", "lineup", "status"]);
const location = z.strictObject({
  role: z.literal("entry"),
  selector: programEvidenceLocator,
  text: z.string().min(1).max(2000),
});
const withheldReport = z.strictObject({ status: z.literal("withheld") });
const report = z.discriminatedUnion("status", [
  withheldReport,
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
const ordinaryStock = z.enum(["available", "low", "sold_out", "day_tickets_only", "not_on_sale"]);
const supplementStock = z.enum([...ordinaryStock.options, "unavailable"]);
const partialAnnouncementFields = ["lineup", "status", "ticketsUrl", "ticketStatus"] as const;
const documentRef = z.strictObject({
  role,
  url: z.string().max(2048),
  observedAt: z.iso.datetime(),
});
const claim = z.strictObject({
  field: requiredFields,
  value: z.json(),
  role,
  excerpt: z.string().trim().min(1).max(2000),
});
const roleReport = z.strictObject({
  status: z.literal("confirmed"),
  editionYear: z.int().min(2000).max(2099),
  documents: z.array(documentRef).min(1).max(3),
  claims: z.array(claim).max(requiredFields.options.length),
  artistListMode: z.literal("additive").optional(),
  lineupScope: z.literal("announcement").optional(),
});
const announcementInterval = z
  .strictObject({ startDate: z.iso.date(), endDate: z.iso.date() })
  .refine(({ startDate, endDate }) => startDate <= endDate);
export type ProgramAnnouncementInterval = z.infer<typeof announcementInterval>;
export function matchesProgramAnnouncementInterval(
  catalogue: { startDate: string | null; endDate: string | null },
  interval: ProgramAnnouncementInterval | undefined | null,
) {
  return (
    !!interval &&
    catalogue.startDate === interval.startDate &&
    catalogue.endDate === interval.endDate
  );
}
const rosterNames = z
  .array(
    z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\p{Cc}<>]+$/u)
      .refine((name) => name === name.trim()),
  )
  .min(1)
  .max(MAX_FIELD_VALUES);
const completeReport = roleReport.extend({
  documents: z.array(documentRef).min(1).max(MAX_SEQUENCE_PAGES),
  optionalHtml: programHtmlDiscovery.optional(),
  ordinaryAdmission: z.boolean().optional(),
  requiredFields: requiredSubset,
  warnings: z.array(z.string().max(2000)).max(80),
  claims: z.array(claim.extend({ field: programCandidateField })).max(80),
  editionInterval: announcementInterval.optional(),
  sourceCredits: rosterNames.optional(),
});
const artistRoster = z.strictObject({
  interval: announcementInterval,
  visible: rosterNames,
  performers: rosterNames,
});
const chainedReport = roleReport.extend({
  announcementInterval: announcementInterval.optional(),
  artistRoster: artistRoster.optional(),
});
const documentReport = roleReport.extend({
  documents: z.tuple([documentRef]),
  interval: announcementInterval.nullable(),
  artistRoster: artistRoster.optional(),
});
const rawCandidate = z.record(z.string(), z.unknown());
const fieldYears = z.partialRecord(programCandidateField, z.array(z.int()).min(1).max(8));

function sameDocument(
  { role, url, observedAt }: z.infer<typeof documentRef>,
  document: RecipeProgramDocument,
) {
  return role === document.stepId && url === document.url && observedAt === document.observedAt;
}

/** Preview, selection and scheduled ingestion run the same stored pair on the same input. */
export async function runStoredProgram(
  { binding, recipe }: { binding: RecipeBinding; recipe: z.infer<typeof recipeProgram> },
  input: RecipeProgramInput,
) {
  const result = await runnerForBinding(binding)(recipe.source, input);
  const verification =
    result.status === "parsed"
      ? await runStoredRecipeVerification(recipe, input, binding)
      : undefined;
  return { result, verification };
}

/** Reuse the runner and retain the same aggregate proof in the existing capture format. */
export async function runStoredRecipeVerification(
  {
    verification,
    verificationExecution,
  }: { verification?: string; verificationExecution?: "perDocument" },
  input: RecipeProgramInput,
  binding?: RecipeBinding,
): Promise<RecipeProgramResult | undefined> {
  if (!verification) return;
  const run = binding ? runnerForBinding(binding) : runRecipeProgram;
  if (!verificationExecution) return run(verification, input);
  const [entry, child, terminal] = input.documents;
  const chain = binding?.linkedHtmlChain;
  if (
    entry?.stepId !== "entry" ||
    (chain
      ? input.documents.length !== 3 ||
        child?.stepId !== chain.first.role ||
        terminal?.stepId !== chain.second.role
      : input.documents.length > 2) ||
    input.documents.some(({ format }) => format !== "html") ||
    child?.stepId === entry.stepId
  )
    return programFailure("invalidInput");
  const deadline = recipeProgramDeadline();
  const reports = [];
  for (const document of input.documents) {
    const result = await run(verification, { ...input, documents: [document] }, deadline);
    if (result.status !== "parsed") return result;
    if ((chain || !child) && withheldReport.safeParse(result.value).success) return result;
    const report = documentReport.safeParse(result.value);
    if (
      !report.success ||
      (report.data.artistRoster && (!chain || document !== entry)) ||
      report.data.editionYear !== input.editionYear ||
      !sameDocument(report.data.documents[0], document) ||
      report.data.claims.some(({ role }) => role !== document.stepId)
    )
      return programFailure("invalidOutput");
    reports.push(report.data);
  }
  if (chain) {
    const [home, intermediate, announcement] = reports;
    if (
      home.interval !== null ||
      intermediate.interval !== null ||
      [home, intermediate].some(
        ({ artistListMode, lineupScope }) => artistListMode || lineupScope,
      ) ||
      intermediate.claims.length ||
      announcement.artistListMode !== "additive" ||
      announcement.lineupScope !== "announcement"
    )
      return programFailure("invalidOutput");
    const { interval, ...header } = announcement;
    return {
      status: "parsed",
      value: {
        ...header,
        documents: reports.flatMap(({ documents }) => documents),
        claims: reports.flatMap(({ claims }) => claims),
        ...(interval && { announcementInterval: interval }),
        ...(home.artistRoster && { artistRoster: home.artistRoster }),
      },
    };
  }
  const [primary, secondary] = reports;
  const { interval, claims, documents, ...header } = primary;
  const date = (field: "startDate" | "endDate") =>
    claims.find((item) => item.field === field)?.value;
  if (
    !interval ||
    interval.startDate !== date("startDate") ||
    interval.endDate !== date("endDate") ||
    interval.startDate > interval.endDate ||
    (secondary &&
      (secondary.artistListMode ||
        secondary.lineupScope ||
        (!secondary.interval && secondary.claims.length)))
  )
    return programFailure("invalidOutput");
  const corroborated = secondary && isDeepStrictEqual(secondary.interval, interval);
  return {
    status: "parsed",
    value: {
      ...header,
      documents: [...documents, ...(secondary?.documents ?? [])],
      claims: [...claims, ...(corroborated ? secondary.claims : [])],
    },
  };
}

export function coversStoredVerification(
  allowedFields: ProgramCandidateAuthority["allowedFields"],
  documentRoles?: StoredVerificationAuthority["documentRoles"],
  partialAnnouncement?: true,
  completeCandidate?: StoredVerificationAuthority["completeCandidate"],
) {
  if (completeCandidate)
    return (
      !!documentRoles &&
      Object.keys(documentRoles).length === allowedFields.length &&
      allowedFields.every((field) => Object.hasOwn(documentRoles, field)) &&
      completeCandidate.requiredFields.every((field) => allowedFields.includes(field))
    );
  if (partialAnnouncement)
    return (
      documentRoles !== undefined &&
      allowedFields.length === partialAnnouncementFields.length &&
      Object.keys(documentRoles).length === allowedFields.length &&
      partialAnnouncementFields.every(
        (field) => allowedFields.includes(field) && Object.hasOwn(documentRoles, field),
      )
    );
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
  if (binding.pageSequence || verification?.completeCandidate?.pageSequence) {
    const sequence = binding.pageSequence;
    const inventory = inventoryRoute(sequence);
    return (
      !!sequence &&
      !!verification?.completeCandidate?.pageSequence &&
      !!roles &&
      (!inventory ||
        (roles.ticketStatus === "pages" &&
          (roles.ticketsUrl === "pages" || roles.ticketsUrl === "entry-and-pages") &&
          roles.startDate === "entry" &&
          roles.endDate === "entry")) &&
      !verification.completeCandidate.optionalHtml &&
      !verification.completeCandidate.navigationFromEntry &&
      !verification.reviewRosterAdditions &&
      Object.values(roles).every(
        (role) =>
          role === "entry" ||
          role === "pages" ||
          role === "entry-and-pages" ||
          (/^page-[1-9][0-9]?$/u.test(role) && Number(role.slice(5)) < sequence.maxPages),
      )
    );
  }
  const chain = binding.linkedHtmlChain;
  const follow = followProgramHtmlChild(binding);
  if (binding.ticketSupplement) {
    if (verification?.completeCandidate?.optionalHtml) return false;
    const { role, primary } = binding.ticketSupplement;
    return (
      !!verification?.completeCandidate &&
      roles?.ticketStatus === role &&
      roles.ticketsUrl === role &&
      (!primary || Object.values(roles).includes(primary.role)) &&
      Object.entries(roles).every(
        ([field, source]) =>
          field === "ticketsUrl" ||
          field === "ticketStatus" ||
          source === "entry" ||
          source === primary?.role,
      )
    );
  }
  const optional = optionalProgramHtml(binding);
  if (verification?.completeCandidate?.optionalHtml || optional) {
    if (
      !optional ||
      !roles ||
      !verification?.completeCandidate?.optionalHtml ||
      chain ||
      binding.linkedText ||
      binding.entryMaxBytes ||
      binding.registeredFetchUrl
    )
      return false;
    const mapped = Object.values(roles);
    const stock = optional.find((item) => item.kind === "pinnedLink");
    const hasTicketRoles = roles.ticketStatus !== undefined || roles.ticketsUrl !== undefined;
    return (
      optional.every(({ role }) => mapped.includes(role)) &&
      mapped.every((role) => role === "entry" || optional.some((item) => item.role === role)) &&
      (!hasTicketRoles ||
        (!!stock && roles.ticketStatus === stock.role && roles.ticketsUrl === stock.role)) &&
      (!verification.completeCandidate.navigationFromEntry || hasTicketRoles)
    );
  }
  if (verification?.completeCandidate && child)
    return (
      !chain &&
      !binding.linkedText &&
      !binding.entryFetchPath &&
      binding.linkedHtml?.children.length === 1 &&
      child.role !== "entry" &&
      roles?.ticketStatus === child.role &&
      roles.ticketsUrl === child.role &&
      Object.entries(roles).every(
        ([field, role]) => field === "ticketsUrl" || field === "ticketStatus" || role === "entry",
      )
    );
  if (verification?.completeCandidate)
    return Boolean(
      !verification.completeCandidate.navigationFromEntry &&
      !chain &&
      (!binding.linkedHtml || follow) &&
      !binding.linkedText &&
      roles &&
      Object.entries(roles).every(([field, role]) =>
        follow
          ? (fields.safeParse(field).success ||
              (reviewsUndatedAnnouncement(verification) && field === "ticketsUrl")) &&
            role === follow.role
          : role === "entry",
      ),
    );
  if (chain)
    return Boolean(
      verification?.partialAnnouncement &&
      roles?.lineup === chain.second.role &&
      roles?.status === chain.second.role &&
      roles?.ticketsUrl === "entry" &&
      roles?.ticketStatus === "entry",
    );
  if (verification?.partialAnnouncement) return false;
  if (follow)
    return (
      !!roles &&
      roles.startDate === follow.role &&
      roles.endDate === follow.role &&
      Object.entries(roles).every(
        ([field, role]) => fields.safeParse(field).success && role === follow.role,
      )
    );
  if (!roles) return !child;
  if (!child)
    return (
      !binding.linkedHtml &&
      !binding.linkedText &&
      Object.entries(roles).every(
        ([field, role]) => fields.safeParse(field).success && role === "entry",
      )
    );
  return (
    !!child &&
    roles.ticketsUrl === child.role &&
    roles.ticketStatus === child.role &&
    roles.startDate === "entry" &&
    roles.endDate === "entry" &&
    Object.values(roles).every((role) => role === "entry" || role === child.role)
  );
}

export function hasLinkedVerificationRole(verification?: StoredVerificationAuthority) {
  return (
    !verification?.partialAnnouncement &&
    (verification?.completeCandidate?.pageSequence === true ||
      Object.values(verification?.documentRoles ?? {}).some((role) => role !== "entry"))
  );
}

/** Keep the admission protocol separate from a followed article. Selection verifies each role. */
export function hasStoredVerificationChild(verification?: StoredVerificationAuthority) {
  if (verification?.completeCandidate?.pageSequence) return false;
  const roles = verification?.documentRoles;
  if (!roles?.ticketsUrl || !roles.ticketStatus || !hasLinkedVerificationRole(verification))
    return false;
  return (
    !verification?.completeCandidate ||
    (roles.ticketStatus !== "entry" && roles.ticketsUrl === roles.ticketStatus)
  );
}

function storedRoleFacts(raw: Record<string, unknown>, editionYear: number) {
  const { ticketSupplement, fieldEditionYears, ...facts } = raw;
  if (fieldEditionYears !== undefined) {
    const years = fieldYears.safeParse(fieldEditionYears);
    if (
      !years.success ||
      Object.values(years.data).some((years) => years.some((year) => year !== editionYear))
    )
      return;
    facts.fieldEditionYears = Object.fromEntries(
      Object.entries(years.data).filter(([field]) => facts[field] !== undefined),
    );
  }
  return { facts, ticketSupplement };
}

function storedVerificationDiagnostic(candidate: FestivalCandidate) {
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

function captureRoles(documents: readonly RecipeProgramDocument[]) {
  return new Map(
    documents.map((doc) => [doc.stepId, { ...doc, contentHash: sha256Text(doc.body) }]),
  );
}

function verifiedRoleEvidence(
  claims: z.infer<typeof completeReport>["claims"],
  byRole: ReturnType<typeof captureRoles>,
  entryFetchUrl?: string,
): FieldEvidence[] {
  return claims.map(({ field, role, excerpt }) => {
    const capture = byRole.get(role)!;
    return {
      field,
      excerpt,
      sourceUrl: role === "entry" && entryFetchUrl ? entryFetchUrl : capture.url,
      observedAt: capture.observedAt,
      contentHash: capture.contentHash,
      adapter: "recipe-program",
    };
  });
}

/** The reviewed verifier owns the extraction. Bind both independent entry lists to the article. */
function corroborateCredits(
  roster: z.infer<typeof artistRoster>,
  announcement: string[],
  entry: RecipeProgramDocument & { contentHash: string },
  verificationSha256: string,
) {
  const key = (name: string) => artistOrthographyKey(name.normalize("NFC"));
  const positions = (labels: string[]) => {
    const index = new Map<string, number>();
    for (const [position, label] of labels.entries()) {
      const owner = key(label);
      index.set(owner, index.has(owner) ? -1 : position);
    }
    return index;
  };
  const visible = positions(roster.visible);
  const performers = positions(roster.performers);
  if (positions(announcement).size !== announcement.length) return;
  const credits = [];
  for (const name of announcement) {
    const visibleIndex = visible.get(key(name));
    const performerIndex = performers.get(key(name));
    if (
      visibleIndex === undefined ||
      performerIndex === undefined ||
      roster.visible[visibleIndex] !== name ||
      roster.performers[performerIndex] !== name
    )
      return;
    credits.push({ name, visibleIndex, performerIndex });
  }
  return {
    role: "entry" as const,
    sourceUrl: entry.url,
    observedAt: entry.observedAt,
    contentHash: entry.contentHash,
    verificationSha256,
    interval: roster.interval,
    credits,
  };
}
export type ArtistCreationEvidence = NonNullable<ReturnType<typeof corroborateCredits>>;

/** Match claims for a partial announcement and ordinary admission kept in separate roles. */
function verifyChainedStoredCandidate(
  value: unknown,
  documents: readonly RecipeProgramDocument[],
  binding: RecipeBinding,
  authority: ProgramCandidateAuthority & {
    evidenceAuthority: { storedVerification: StoredVerificationAuthority };
  },
  verification: RecipeProgramResult | undefined,
) {
  const stored = authority.evidenceAuthority.storedVerification;
  const { documentRoles: roles, partialAnnouncement } = stored;
  const chain = binding.linkedHtmlChain;
  const [entry, index, article] = documents;
  if (
    !chain ||
    documents.length !== 3 ||
    !roles ||
    !matchesStoredVerificationRoles(binding, stored) ||
    !coversStoredVerification(authority.allowedFields, roles, partialAnnouncement) ||
    entry.stepId !== "entry" ||
    index?.stepId !== chain.first.role ||
    article?.stepId !== chain.second.role ||
    [entry, index, article].some(({ format }) => format !== "html") ||
    entry.url !== authority.sourceUrl ||
    entry.url !== binding.origin + binding.entryPath ||
    index.url !== binding.origin + chain.first.targetPath ||
    !chainedProgramHtmlTargetPath(binding, article.url) ||
    entry.observedAt > index.observedAt ||
    index.observedAt > article.observedAt ||
    binding.editionYear !== authority.editionYear
  )
    return wrongCapture;
  if (verification?.status !== "parsed") return blocked;
  const raw = rawCandidate.safeParse(value);
  if (!raw.success) return blocked;
  const evidence = storedRoleFacts(raw.data, authority.editionYear);
  if (!evidence) return wrongCapture;
  const { facts, ticketSupplement } = evidence;
  const canonicalSupplement = {
    sourceUrl: entry.url,
    ticketUrl: entry.url,
    editionYear: authority.editionYear,
  };
  const byRole = captureRoles([entry, article]);
  const home = byRole.get("entry")!;
  const decoded = readProgramCandidate(facts, entry, authority, (evidence) => {
    const expected = byRole.get(roles[evidence.field as keyof typeof roles] ?? "");
    // Older parsers attribute partial status to the entry even when the article establishes it.
    const capture =
      evidence.field === "status" && evidence.sourceUrl === entry.url ? home : expected;
    return (
      !!capture &&
      evidence.sourceUrl === capture.url &&
      (evidence.observedAt === capture.observedAt || evidence.observedAt === entry.observedAt) &&
      (evidence.contentHash === undefined || evidence.contentHash === capture.contentHash)
    );
  });
  if (decoded.status === "blocked") return blocked;
  const { candidate } = decoded;
  if (withheldReport.safeParse(verification.value).success)
    return storedVerificationDiagnostic(candidate);
  const parsed = chainedReport.safeParse(verification.value);
  if (!parsed.success || decoded.status !== "decoded") return blocked;
  const proof = parsed.data;
  const captures = [entry, index, article];
  if (
    proof.editionYear !== authority.editionYear ||
    proof.documents.length !== captures.length ||
    proof.documents.some((reference, position) => !sameDocument(reference, captures[position]))
  )
    return wrongCapture;
  if (
    !isDeepStrictEqual(ticketSupplement, canonicalSupplement) ||
    candidate.ticketsUrl !== entry.url ||
    candidate.ticketStatus === "unknown" ||
    candidate.status !== "partial" ||
    candidate.artistListMode !== "additive" ||
    candidate.lineupScope !== "announcement" ||
    !candidate.lineup?.length ||
    proof.artistListMode !== candidate.artistListMode ||
    proof.lineupScope !== candidate.lineupScope ||
    candidate.warnings.length ||
    decoded.fields.length !== authority.allowedFields.length ||
    candidate.evidence.length !== decoded.fields.length ||
    proof.claims.length !== decoded.fields.length ||
    new Set(proof.claims.map(({ field }) => field)).size !== decoded.fields.length ||
    proof.claims.some(
      ({ field, value, role }) =>
        !decoded.fields.includes(field) ||
        role !== roles[field] ||
        !isDeepStrictEqual(candidate[field], value),
    )
  )
    return blocked;
  const creationEvidence =
    proof.artistRoster &&
    corroborateCredits(proof.artistRoster, candidate.lineup, home, stored.sha256);
  if (
    Boolean(stored.reviewArtistCreation) !== Boolean(proof.artistRoster) ||
    (proof.artistRoster &&
      (!creationEvidence ||
        !matchesProgramAnnouncementInterval(
          proof.artistRoster.interval,
          proof.announcementInterval,
        )))
  )
    return blocked;
  // The announcement and its admission are one decision, so a contradiction withholds both.
  const notice = contradictingNotice(candidate, documents, authority);
  if (notice)
    return storedVerificationDiagnostic({
      ...candidate,
      warnings: [...candidate.warnings, soldOutReview(notice)],
    });
  return {
    status: "verified" as const,
    candidate: { ...candidate, ticketSupplement: canonicalSupplement },
    ...(creationEvidence && { creationEvidence }),
    fields: decoded.fields,
    catalogueTitleInterval: undefined,
    verifiedEvidence: verifiedRoleEvidence(proof.claims, byRole),
    announcementInterval: proof.announcementInterval,
  };
}

/** Match an independently reviewed verifier to previously validated HTML captures. */
export function verifyRoleBoundStoredCandidate(
  value: unknown,
  documents: readonly RecipeProgramDocument[],
  binding: RecipeBinding,
  authority: ProgramCandidateAuthority & {
    evidenceAuthority: { storedVerification: StoredVerificationAuthority };
  },
  verification: RecipeProgramResult | undefined,
) {
  const sequence = binding.pageSequence;
  if (!documents.length || (!sequence && documents.length > 3)) return wrongCapture;
  if (binding.linkedHtmlChain)
    return verifyChainedStoredCandidate(value, documents, binding, authority, verification);
  const optional = optionalProgramHtml(binding);
  const supplement = binding.ticketSupplement;
  const routes = ticketDocumentRoutes(binding);
  if (routes) {
    if (
      routes.length !== documents.length ||
      routes.some(({ stepId, format, url }, index) => {
        const doc = documents[index];
        return (
          !doc ||
          doc.stepId !== stepId ||
          doc.format !== format ||
          doc.url !== url ||
          (index > 0 && doc.observedAt < documents[index - 1]!.observedAt)
        );
      })
    )
      return wrongCapture;
  } else if (documents[2] && ((!optional && !sequence) || !documents[1])) return wrongCapture;
  const { storedVerification } = authority.evidenceAuthority;
  const declaredRoles = storedVerification.documentRoles;
  const follow = followProgramHtmlChild(binding);
  const child = follow ?? requiredProgramHtmlChild(binding);
  const [entry, linked, terminal] = documents;
  if (
    !declaredRoles ||
    !matchesStoredVerificationRoles(binding, storedVerification) ||
    !coversStoredVerification(
      authority.allowedFields,
      declaredRoles,
      undefined,
      storedVerification.completeCandidate,
    ) ||
    entry.stepId !== "entry" ||
    entry.format !== "html" ||
    entry.url !== authority.sourceUrl ||
    binding.origin + binding.entryPath !== entry.url ||
    binding.editionYear !== authority.editionYear ||
    (!supplement &&
      !sequence &&
      (child
        ? !linked ||
          linked.stepId !== child.role ||
          linked.format !== "html" ||
          !matchesProgramHtmlTarget(binding, child, linked.url) ||
          linked.observedAt < entry.observedAt
        : !optional && Boolean(linked)))
  )
    return wrongCapture;
  if (follow) {
    const { stepId: _step, ...parent } = entry;
    const link = discoverProgramHtmlChildren(binding, parent);
    if (
      link.status !== "proved" ||
      link.roles[0].outcome !== "approved" ||
      link.roles[0].url !== linked?.url
    )
      return wrongCapture;
  }
  if (verification?.status !== "parsed") return blocked;
  const raw = rawCandidate.safeParse(value);
  if (!raw.success) return blocked;
  if (
    sequence &&
    (documents.length > sequence.maxPages ||
      documents.some(
        (page, i) =>
          page.stepId !== (i ? "page-" + i : "entry") ||
          !page.body.trim() ||
          (i > 0 && pageFormat(binding.origin, sequence.routes, page.url) !== page.format) ||
          (i > 0 && page.observedAt < documents[i - 1].observedAt),
      ))
  )
    return wrongCapture;
  let discovered;
  if (optional) {
    const { stepId: _step, ...parent } = entry;
    const result = discoverProgramHtmlChildren(binding, parent, linked?.url ?? null);
    if (result.status !== "proved") return wrongCapture;
    discovered = result.roles;
    const approved = discovered.filter((item) => item.outcome === "approved");
    if (
      documents.length !== approved.length + 1 ||
      approved.some(({ url, role }, index) => {
        const item = documents[index + 1];
        return (
          item.stepId !== role ||
          item.url !== url ||
          item.format !== "html" ||
          item.observedAt < documents[index].observedAt
        );
      })
    )
      return wrongCapture;
  }
  const inventory = inventoryRoute(sequence);
  const ticket = sequence
    ? inventory
      ? documents.at(-1)
      : undefined
    : optional
      ? documents.find((item) => item.stepId === declaredRoles.ticketStatus)
      : follow
        ? undefined
        : (terminal ?? linked);
  const byRole = captureRoles(documents);
  if (
    inventory &&
    (!ticket ||
      ticket.url !== inventory.url ||
      ticket.format !== "json" ||
      !matchesInventoryDocument(inventory, ticket.body))
  )
    return wrongCapture;
  const product = inventory && inventoryPlan(inventory.inventory.source).scope;
  const { completeCandidate } = storedVerification;
  const evidence = storedRoleFacts(raw.data, authority.editionYear);
  if (!evidence) return wrongCapture;
  const { facts, ticketSupplement } = evidence;
  const expectedSupplement = ticket && {
    sourceUrl: entry.url,
    ticketUrl: ticket.url,
    editionYear: authority.editionYear,
    ...(product && { scope: product }),
  };
  const hasAdmission =
    ticketSupplement !== undefined || (!!optional && facts.ticketStatus !== undefined);
  const pageAdmission = !!completeCandidate && !ticket && facts.ticketStatus !== undefined;
  if (pageAdmission && !ordinaryStock.safeParse(facts.ticketStatus).success) return blocked;
  let roles = declaredRoles;
  if (optional && !ticket && (facts.ticketStatus !== undefined || facts.ticketsUrl !== undefined))
    return wrongCapture;
  if (optional || (completeCandidate && ticket)) {
    for (const { stepId: _step, ...capture } of documents)
      if (!parseProgramCapture(binding, capture).success || !capture.body.trim())
        return wrongCapture;
  }
  if (completeCandidate && ticket) {
    if (
      optional &&
      facts.ticketsUrl !== undefined &&
      (typeof facts.ticketsUrl !== "string" ||
        !provesProgramHtmlDestination(binding, ticket, facts.ticketsUrl))
    )
      return wrongCapture;
    if (hasAdmission) {
      if (ticket.format === "json") {
        try {
          const value = JSON.parse(ticket.body);
          if (!value || typeof value !== "object") return blocked;
        } catch {
          return blocked;
        }
      }
      const destination = typeof facts.ticketsUrl === "string" && URL.parse(facts.ticketsUrl);
      if (
        !destination ||
        (inventory
          ? destination.href !== inventory.inventory.purchaseUrl
          : supplement
            ? destination.href !== supplement.purchaseUrl
            : destination.origin !== binding.origin) ||
        destination.href !== facts.ticketsUrl ||
        ((!optional || ticketSupplement !== undefined) &&
          !isDeepStrictEqual(ticketSupplement, expectedSupplement)) ||
        !(supplement || inventory ? supplementStock : ordinaryStock).safeParse(facts.ticketStatus)
          .success
      )
        return wrongCapture;
    } else {
      if (facts.ticketStatus !== undefined) return wrongCapture;
      if (facts.ticketsUrl !== undefined && (!optional || completeCandidate.navigationFromEntry)) {
        // A retained homepage link can only support a warning, never admission.
        if (
          !completeCandidate.navigationFromEntry ||
          facts.ticketsUrl !== (supplement?.purchaseUrl ?? ticket.url)
        )
          return wrongCapture;
        roles = { ...declaredRoles, ticketsUrl: "entry" };
      }
    }
  } else if (completeCandidate && hasAdmission) return wrongCapture;
  if (
    !completeCandidate &&
    (hasAdmission
      ? !ticket ||
        !isDeepStrictEqual(ticketSupplement, expectedSupplement) ||
        facts.ticketsUrl !== ticket.url ||
        facts.ticketStatus !== "available"
      : facts.ticketsUrl !== undefined || facts.ticketStatus !== undefined)
  )
    return wrongCapture;
  const optionalProof = optional && completeReport.safeParse(verification.value);
  if (
    optionalProof &&
    (!optionalProof.success || !isDeepStrictEqual(discovered, optionalProof.data.optionalHtml))
  )
    return wrongCapture;
  const optionalClaims = optionalProof?.success ? optionalProof.data.claims : undefined;
  const sequenceProof = sequence && completeReport.safeParse(verification.value);
  if (sequenceProof && !sequenceProof.success) return blocked;
  const sequenceClaims = sequenceProof?.success ? sequenceProof.data.claims : undefined;
  if (
    inventory &&
    sequenceClaims?.some(({ field, role }) => {
      if (field === "ticketsUrl" && role === "entry" && roles.ticketsUrl === "entry-and-pages")
        return false;
      return (field === "ticketStatus" || field === "ticketsUrl") !== (role === ticket?.stepId);
    })
  )
    return wrongCapture;
  let position = 0;
  const decoded = readProgramCandidate(facts, entry, authority, (evidence) => {
    const role =
      (optionalClaims ?? sequenceClaims)?.[position++]?.role ??
      roles[evidence.field as keyof typeof roles];
    const document = byRole.get(role ?? "");
    return (
      !!document &&
      (document.url === evidence.sourceUrl ||
        ((!!optional || !!inventory) &&
          document.stepId === ticket?.stepId &&
          (evidence.field === "ticketsUrl" || evidence.field === "ticketStatus") &&
          evidence.sourceUrl === facts.ticketsUrl) ||
        ((!inventory || document.stepId !== ticket?.stepId) &&
          (!!follow || !!optional || !!sequence || document.stepId === supplement?.primary?.role) &&
          evidence.sourceUrl === entry.url &&
          evidence.observedAt === entry.observedAt)) &&
      [document.observedAt, entry.observedAt].includes(evidence.observedAt) &&
      (evidence.contentHash === undefined || evidence.contentHash === document.contentHash)
    );
  });
  if (decoded.status === "blocked") return blocked;
  if (
    reviewsDatedAnnouncement(storedVerification) &&
    withheldReport.safeParse(verification.value).success
  )
    return storedVerificationDiagnostic(decoded.candidate);
  const report =
    sequenceProof ??
    optionalProof ??
    (completeCandidate
      ? completeReport.safeParse(verification.value)
      : roleReport.safeParse(verification.value));
  if (!report.success || decoded.status !== "decoded") return blocked;
  const proof = report.data;
  if (
    proof.editionYear !== authority.editionYear ||
    proof.documents.length !== documents.length ||
    proof.documents.some((reference, index) => !sameDocument(reference, documents[index]))
  )
    return wrongCapture;
  const { candidate, fields: observedFields } = decoded;
  const interval = "editionInterval" in proof ? proof.editionInterval : undefined;
  const sourceCredits = "sourceCredits" in proof ? proof.sourceCredits : undefined;
  if (
    inventory &&
    hasAdmission &&
    (!interval ||
      !candidate.startDate ||
      !candidate.endDate ||
      candidate.headliners ||
      (candidate.lineup &&
        (Boolean(candidate.lineupScope) !== Boolean(candidate.artistListMode) ||
          candidate.status !== "partial")))
  )
    return blocked;
  if (reviewsUndatedAnnouncement(storedVerification) !== Boolean(sourceCredits)) return blocked;
  if (
    sourceCredits &&
    (interval ||
      candidate.status !== "partial" ||
      candidate.artistListMode !== "additive" ||
      candidate.lineupScope !== "announcement" ||
      candidate.warnings.length ||
      candidate.observedEditionYears.length !== 1 ||
      candidate.observedEditionYears[0] !== authority.editionYear ||
      sourceCredits.length !== candidate.lineup?.length ||
      new Set(sourceCredits.map((name) => name.normalize("NFC").toLowerCase())).size !==
        sourceCredits.length ||
      proof.claims.length !== observedFields.length)
  )
    return blocked;
  if (
    interval &&
    (editionDateProblem(authority.editionYear, interval.startDate, interval.endDate) ||
      (candidate.startDate && candidate.startDate !== interval.startDate) ||
      (candidate.endDate && candidate.endDate !== interval.endDate))
  )
    return wrongCapture;
  if (completeCandidate) {
    if (
      !("requiredFields" in proof) ||
      !("warnings" in proof) ||
      (!optional && "optionalHtml" in proof) ||
      ("ordinaryAdmission" in proof &&
        proof.ordinaryAdmission === false &&
        !(optional && ticket)) ||
      ("ordinaryAdmission" in proof && proof.ordinaryAdmission === true) !==
        (hasAdmission || pageAdmission) ||
      !isDeepStrictEqual(completeCandidate.requiredFields, proof.requiredFields) ||
      !isDeepStrictEqual(candidate.warnings, proof.warnings) ||
      !completeCandidate.requiredFields.every((field) => observedFields.includes(field)) ||
      proof.claims.some(({ field }, index) => candidate.evidence[index]?.field !== field)
    )
      return blocked;
  }
  if (
    proof.artistListMode !== candidate.artistListMode ||
    proof.lineupScope !== candidate.lineupScope ||
    candidate.evidence.length !== proof.claims.length ||
    (!completeCandidate && proof.claims.length !== observedFields.length) ||
    new Set(proof.claims.map(({ field }) => field)).size !== observedFields.length ||
    (!completeCandidate &&
      observedFields.length !==
        authority.allowedFields.length - (ticket && !hasAdmission ? 2 : 0)) ||
    (ticket &&
      !hasAdmission &&
      !candidate.warnings.length &&
      !(optionalProof?.success && optionalProof.data.ordinaryAdmission === false)) ||
    (optionalClaims &&
      observedFields.some(
        (field) =>
          !optionalClaims.some((item) => item.field === field && item.role === roles[field]),
      )) ||
    (sequenceClaims &&
      observedFields.some((field) => {
        if (roles[field] !== "entry-and-pages") return false;
        const claims = sequenceClaims.filter((item) => item.field === field);
        return (
          !claims.some((item) => item.role === "entry") ||
          !claims.some((item) => item.role !== "entry" && byRole.has(item.role))
        );
      })) ||
    proof.claims.some(
      ({ field, value, role }) =>
        !observedFields.includes(field) ||
        (role !== roles[field] &&
          !(
            sequence &&
            byRole.has(role) &&
            (roles[field] === "entry-and-pages" || (roles[field] === "pages" && role !== "entry"))
          ) &&
          (!optionalClaims ||
            !(
              field === "ticketsUrl" &&
              role === "entry" &&
              hasAdmission &&
              completeCandidate?.navigationFromEntry &&
              candidate.ticketsUrl === ticket?.url
            ))) ||
        !isDeepStrictEqual(candidate[field], value),
    )
  )
    return blocked;
  const retained: FestivalCandidate = {
    ...candidate,
    ...(hasAdmission && expectedSupplement && { ticketSupplement: expectedSupplement }),
  };
  const verified = {
    status: "verified" as const,
    candidate: retained,
    fields: observedFields,
    ...(interval && { editionInterval: interval }),
    ...(sourceCredits && { sourceCredits }),
    catalogueTitleInterval: undefined,
    verifiedEvidence: verifiedRoleEvidence(proof.claims, byRole, recipeEntryFetchUrl(binding)),
  };
  return withoutContradictedTickets(verified, documents, authority);
}

function observeLocations(
  document: RecipeProgramDocument,
  proof: Extract<z.infer<typeof report>, { status: "confirmed" }>,
  diagnosticOnly = false,
  pause?: PauseWitness,
) {
  const html = loadPage(document.body);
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
  const excluded = nonCreditMarkup + ", details:not([open])";
  const shown = (node: AnyNode) =>
    admissionVisible(html, html(node)) && !isInside(html, html(node), excluded);
  const matches = ({ selector, text }: Pick<z.infer<typeof location>, "selector" | "text">) => {
    const wanted = compactText(text);
    const found = withCompactText(scope.find(selector), (value) => value === wanted, shown);
    // Nested matches of the same text are ambiguous without reading each of them.
    if (!nestsWithinLimit(found)) return found;
    return found.filter((_, node) => {
      if (!shown(node)) return false;
      const visible = copyVisibleDescendants(html, html(node));
      visible.find(excluded).remove();
      return normalized(renderedTicketText(visible)) === normalized(text);
    });
  };
  const located = [
    proof.edition,
    ...proof.claims.map(({ witness }) => witness),
    ...(pause?.mentions ?? []),
  ].map(matches);
  if (
    !new RegExp(`\\b${proof.editionYear}\\b`, "u").test(proof.edition.text) ||
    located.some((node) => node.length !== 1)
  )
    return;
  // A no-fact notice can explicitly contrast this edition with a later one.
  if (diagnosticOnly) {
    const nodes = html(located.flatMap((node) => node.toArray()));
    return (
      hasCurrentEditionMarkers(html, nodes.add(nodes.parents()), proof.editionYear) &&
      (!pause || announcesOnlyPause(html, nodes, proof, pause, excluded))
    );
  }
  return hasCurrentLineupEdition(
    html,
    scope,
    new Set(located.flatMap((node) => node.toArray())),
    proof.editionYear,
  );
}

const noAnnouncement = z.strictObject({ status: z.literal("noAnnouncement") });

/** Project independently matched facts using only the actual document's provenance. */
export function verifyStoredCandidate(
  value: unknown,
  document: RecipeProgramDocument,
  authority: ProgramCandidateAuthority,
  verification: RecipeProgramResult | undefined,
  {
    diagnosticOnly,
    noAnnouncement: quiet,
    proposePause,
  }: Pick<StoredVerificationAuthority, "diagnosticOnly" | "noAnnouncement" | "proposePause"> = {},
) {
  if (
    verification?.status !== "parsed" ||
    document.stepId !== "entry" ||
    document.format !== "html" ||
    (diagnosticOnly
      ? authority.allowedFields.length !== 0
      : !coversStoredVerification(authority.allowedFields))
  )
    return blocked;
  const reports = proposePause
    ? readPauseReports(value, verification.value)
    : { candidate: value, report: verification.value };
  if (!reports) return blocked;
  const decoded = readProgramCandidate(reports.candidate, document, authority);
  if (decoded.status === "blocked") return blocked;
  const { candidate } = decoded;
  if (quiet) {
    if (
      !diagnosticOnly ||
      decoded.status !== "decoded" ||
      !document.body.trim() ||
      !noAnnouncement.safeParse(verification.value).success
    )
      return blocked;
    return {
      status: "verified" as const,
      candidate,
      fields: decoded.fields,
      catalogueTitleInterval: undefined,
      verifiedEvidence: [],
    };
  }
  const verified = report.safeParse(reports.report);
  if (!verified.success) return blocked;
  const proof = verified.data;
  if (diagnosticOnly) {
    const pause = "pause" in reports ? reports.pause : undefined;
    if (
      decoded.status !== "diagnostic" ||
      proof.status !== "confirmed" ||
      proof.editionYear !== authority.editionYear ||
      proof.claims.length ||
      proof.artistListMode ||
      proof.lineupScope ||
      !/^[^\p{Cc}<>]{1,320}$/u.test(proof.edition.text) ||
      !isDeepStrictEqual(candidate.warnings, [proof.edition.text]) ||
      !observeLocations(document, proof, true, pause)
    )
      return blocked;
    if (!pause) return decoded;
    const lifecycle = pauseProposal(authority, document, proof.edition.text, pause);
    return lifecycle ? { ...decoded, candidate: { ...candidate, lifecycle } } : blocked;
  }
  if (proof.status === "withheld") return storedVerificationDiagnostic(candidate);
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

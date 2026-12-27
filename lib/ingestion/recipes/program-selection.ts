import type { Prisma } from "@prisma/client";
import { pageFormat } from "../public-page-route.mjs";
import { inventoryRoute } from "./inventory-document.ts";
import { z } from "zod";
import { editionFactKinds, editionFactsIn, matchesEditionFactScope } from "../edition-facts.ts";
import { MAX_SEQUENCE_PAGES, PROGRAM_INPUT_BYTES } from "../program-budgets.ts";
import {
  programCandidateField,
  type ProgramCandidateAuthority,
} from "../recipe-program/candidate-result.ts";
import {
  programCandidateEvidenceAuthority,
  verifyProgramCandidateEvidence,
} from "../recipe-program/candidate-evidence.ts";
import {
  programCardWitnessRef,
  readProgramCardLineupProposal,
  verifyProgramCardLineupEvidence,
  type ProgramCardLineupAuthority,
  type ProgramCardPair,
  type ProgramCardWitnessRef,
} from "../recipe-program/card-lineup-evidence.ts";
import { verifyProgramDateEvidence } from "../recipe-program/date-evidence.ts";
import {
  verifyProgramLineupEvidence,
  type ProgramLineupAuthority,
} from "../recipe-program/evidence.ts";
import { serializeCapturedProgramResult } from "../recipe-program/protocol.ts";
import {
  coversStoredVerification,
  hasLinkedVerificationRole,
  hasStoredVerificationChild,
  isDirectDiagnosticEntry,
  matchesDatedAnnouncement,
  matchesProgramAnnouncementInterval,
  reviewsDatedAnnouncement,
  reviewsUndatedAnnouncement,
  matchesStoredVerificationRoles,
  runStoredProgram,
} from "../recipe-program/stored-verification.ts";
import { jsonDigest } from "./json-digest.ts";
import {
  captureAcquisition,
  captureTimestamp,
  programCaptureInputSchema,
  MAX_RECIPE_CAPTURE_RETENTION_MS,
  sha256Text,
  supportsCaptureFormat,
  supportsPageFormat,
  type Capture,
} from "./capture.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import {
  isArchiveWatchSource,
  matchesProgramSourceTransport,
  type loadApplicableStoredRecipeDraft,
} from "./drafts.ts";
import {
  nativeProgramDocumentCount,
  validNativeProgramCount,
  programCaptureInput,
  proveProgramHtmlChainCaptures,
  requiredProgramHtmlChild,
  ticketDocumentRoutes,
  type ProgramHtmlChainProof,
} from "./program-captures.ts";
import {
  chainedProgramHtmlTargetPath,
  matchesProgramHtmlTarget,
  programHtmlDiscovery,
  programHtmlUrls,
} from "./program-html-links.ts";
import { projectDateReview } from "./review-date-plan.ts";
import { verifyScopedLineupInterval } from "./review-lineup-scope.ts";
import { prepareProgramCaptureSet, readSealedRecipePair } from "./sealed-replay.ts";
import {
  readRecipeSourceAuthority,
  recipeSourceAuthorityKey,
  recordsCompleteArchiveAuthority,
  recordsCompleteCandidateAuthority,
  recordsCompleteDateAuthority,
} from "./source-authority.ts";
import {
  followProgramHtmlChild,
  optionalProgramHtml,
  selectedProgramLink,
  recipeEntryFetchUrl,
  recipeRevision,
} from "./schema.ts";
import { importedEditionWhere } from "../../catalog/new-edition.ts";
import { officialSiteHost } from "../../official-site.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const lineupScope = {
  allowedFields: z.tuple([z.literal("lineup")]),
  artistPathPrefix: z
    .string()
    .max(120)
    .regex(/^\/(?:[A-Za-z0-9_-]+\/)+$/),
  continuationText: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !/\p{Cc}/u.test(value)),
};

const datesScope = { allowedFields: z.tuple([z.literal("startDate"), z.literal("endDate")]) };

const candidateScope = {
  profile: z.literal("candidate"),
  evidenceAuthority: programCandidateEvidenceAuthority,
  allowedFields: z
    .array(z.union([programCandidateField, z.enum(editionFactKinds)]))
    .max(programCandidateField.options.length)
    .refine((fields) => new Set(fields).size === fields.length),
};
const matchesCandidateFields = ({
  evidenceAuthority,
  allowedFields,
}: {
  evidenceAuthority: z.infer<typeof programCandidateEvidenceAuthority>;
  allowedFields: ProgramCandidateAuthority["allowedFields"];
}) =>
  Boolean(evidenceAuthority.archiveOnly || evidenceAuthority.storedVerification?.diagnosticOnly) ===
    (allowedFields.length === 0) &&
  matchesEditionFactScope(evidenceAuthority, allowedFields) &&
  (!evidenceAuthority.storedVerification?.reviewRosterAdditions ||
    reviewsDatedAnnouncement(evidenceAuthority.storedVerification) ||
    reviewsUndatedAnnouncement(evidenceAuthority.storedVerification) ||
    (allowedFields.length === 5 &&
      allowedFields.includes("headliners") &&
      allowedFields.includes("lineup") &&
      allowedFields.includes("status"))) &&
  (!evidenceAuthority.storedVerification ||
    evidenceAuthority.storedVerification.diagnosticOnly ||
    coversStoredVerification(
      allowedFields,
      evidenceAuthority.storedVerification.documentRoles,
      evidenceAuthority.storedVerification.partialAnnouncement,
      evidenceAuthority.storedVerification.completeCandidate,
    ));

const evidence = {
  version: z.literal(1),
  registrationAuditId: id,
  programSha256: digest,
  manifestSha256: digest,
  baselineSha256: digest,
  outputSha256: digest,
  expiresAt: captureTimestamp,
};

const entryAcquisition = captureAcquisition.refine(
  ({ contentType }) => contentType === null || supportsCaptureFormat(contentType, "html"),
);
const textAcquisition = captureAcquisition.refine(
  ({ contentType }) => contentType !== null && supportsCaptureFormat(contentType, "text"),
);
const chainedAcquisition = entryAcquisition.refine(({ contentType }) => contentType !== null);
const sequenceAcquisition = captureAcquisition.refine(
  ({ contentType, requestedUrl, logo }) =>
    !!contentType &&
    (supportsCaptureFormat(contentType, "html") ||
      supportsCaptureFormat(contentType, "text") ||
      supportsPageFormat(contentType, "json", requestedUrl, logo)),
);
const supplementAcquisition = sequenceAcquisition.refine(({ logo }) => !logo);
const selectionEvidence = { ...evidence, acquisition: z.tuple([entryAcquisition]) };
export const programShadowScope = z
  .strictObject({ ...candidateScope, authorityAuditId: id })
  .refine(matchesCandidateFields);
const lineupSelection = z.strictObject({ ...selectionEvidence, ...lineupScope });
const cardScope = { allowedFields: lineupScope.allowedFields, cardWitness: programCardWitnessRef };
const cardSelection = z.strictObject({ ...selectionEvidence, ...cardScope });
const datesSelection = z.strictObject({
  ...selectionEvidence,
  ...datesScope,
  authorityAuditId: id,
});
const candidateSelection = z
  .strictObject({
    ...selectionEvidence,
    ...candidateScope,
    authorityAuditId: id,
    acquisition: z.union([
      z.tuple([entryAcquisition]),
      z.tuple([entryAcquisition, z.union([entryAcquisition, textAcquisition])]),
      z.tuple([chainedAcquisition, supplementAcquisition]),
      z.tuple([chainedAcquisition, chainedAcquisition, supplementAcquisition]),
      z.array(sequenceAcquisition).min(1).max(MAX_SEQUENCE_PAGES),
    ]),
  })
  .refine(({ acquisition, evidenceAuthority }) => {
    const [, child] = acquisition;
    if (evidenceAuthority.storedVerification?.completeCandidate?.pageSequence)
      return (
        chainedAcquisition.safeParse(acquisition[0]).success &&
        acquisition.every((receipt) => sequenceAcquisition.safeParse(receipt).success)
      );
    if (acquisition.length > 3) return false;
    if (editionFactsIn(evidenceAuthority) || evidenceAuthority.storedVerification?.diagnosticOnly)
      return acquisition.length === 1 && acquisition[0].contentType === "text/html";
    if (evidenceAuthority.storedVerification?.partialAnnouncement)
      return (
        acquisition.length === 3 &&
        acquisition.every((receipt) => chainedAcquisition.safeParse(receipt).success)
      );
    const stored = evidenceAuthority.storedVerification;
    if (stored?.completeCandidate?.optionalHtml)
      return (
        hasLinkedVerificationRole(stored) &&
        acquisition.every((step) => chainedAcquisition.safeParse(step).success)
      );
    if (stored?.completeCandidate && hasStoredVerificationChild(stored))
      return (
        acquisition.length >= 2 &&
        acquisition.slice(0, -1).every((step) => chainedAcquisition.safeParse(step).success) &&
        supplementAcquisition.safeParse(acquisition.at(-1)).success
      );
    if (acquisition.length === 3) return false;
    if (!entryAcquisition.safeParse(acquisition[0]).success) return false;
    return evidenceAuthority.linkedText
      ? textAcquisition.safeParse(child).success
      : hasLinkedVerificationRole(evidenceAuthority.storedVerification)
        ? entryAcquisition.safeParse(child).success
        : child === undefined;
  })
  .refine(matchesCandidateFields);
export const programSelectionEvidence = z.union([
  lineupSelection,
  cardSelection,
  datesSelection,
  candidateSelection,
]);
export type ProgramSelectionEvidence = z.infer<typeof programSelectionEvidence>;
export const isArchiveProgramScope = (scope: {
  allowedFields: readonly string[];
  profile?: "candidate";
  evidenceAuthority?: { archiveOnly?: true };
}) => scope.profile === "candidate" && scope.evidenceAuthority?.archiveOnly === true;
export function isRequiredHtmlProgramScope(scope: ProgramSelectionEvidence | ProgramAuthority) {
  return (
    "profile" in scope &&
    !isOptionalHtmlProgramScope(scope) &&
    hasStoredVerificationChild(scope.evidenceAuthority.storedVerification)
  );
}
export function isOptionalHtmlProgramScope(scope: ProgramSelectionEvidence | ProgramAuthority) {
  return (
    "profile" in scope &&
    scope.evidenceAuthority.storedVerification?.completeCandidate?.optionalHtml === true
  );
}
export function isPageSequenceProgramScope(scope: ProgramSelectionEvidence) {
  return (
    "profile" in scope &&
    scope.evidenceAuthority.storedVerification?.completeCandidate?.pageSequence === true
  );
}

function isTicketDocumentScope(scope: ProgramSelectionEvidence) {
  return (
    "profile" in scope &&
    !isOptionalHtmlProgramScope(scope) &&
    !!scope.evidenceAuthority.storedVerification?.completeCandidate &&
    hasStoredVerificationChild(scope.evidenceAuthority.storedVerification) &&
    (scope.acquisition.length === 3 || !entryAcquisition.safeParse(scope.acquisition[1]).success)
  );
}
export function isChainedHtmlProgramScope(scope: ProgramSelectionEvidence | ProgramAuthority) {
  return (
    "profile" in scope && scope.evidenceAuthority.storedVerification?.partialAnnouncement === true
  );
}

/** One document per approved receipt. The sealed replay still checks the exact route and order. */
export const programSelectionTarget = z
  .strictObject({
    revision: recipeRevision,
    captures: z.array(programCaptureInputSchema).min(1).max(MAX_SEQUENCE_PAGES),
    programEvidence: programSelectionEvidence,
  })
  .refine(({ captures, programEvidence: scope }) => {
    if (captures.length !== scope.acquisition.length) return false;
    const sequence = isPageSequenceProgramScope(scope);
    const archive = isArchiveProgramScope(scope);
    const stored = "profile" in scope ? scope.evidenceAuthority.storedVerification : undefined;
    // A complete admission pair must attribute both ticket fields to the same document.
    // Sequences have separate role rules for admission and navigation.
    if (!sequence && stored?.completeCandidate) {
      const roles = stored.documentRoles;
      if (roles?.ticketsUrl && roles.ticketStatus && roles.ticketsUrl !== roles.ticketStatus)
        return false;
    }
    const extendedChild =
      !sequence &&
      isRequiredHtmlProgramScope(scope) &&
      !isTicketDocumentScope(scope) &&
      !isChainedHtmlProgramScope(scope);
    let remaining = PROGRAM_INPUT_BYTES;
    return captures.every(({ format, body }, index) => {
      const { contentType, requestedUrl, logo } = scope.acquisition[index];
      const extended = archive || (extendedChild && index === 1);
      const bytes = Buffer.byteLength(body);
      remaining -= Math.max(bytes, logo?.bytes ?? 0);
      if (remaining < 0) return false;
      if (index === 0 || extended || !contentType) return format === "html";
      if (sequence || isTicketDocumentScope(scope))
        return (
          (sequence || format !== "text") &&
          supportsPageFormat(contentType, format, requestedUrl, logo)
        );
      return supportsCaptureFormat(contentType, format);
    });
  });

export type StoredProgramDraft = Extract<
  Awaited<ReturnType<typeof loadApplicableStoredRecipeDraft>>,
  { kind: "program" }
>;

const proofFields = {
  ...evidence,
  pairSha256: digest,
  controlCapture: z
    .strictObject({ id: z.uuidv4(), manifestSha256: digest, expiresAt: captureTimestamp })
    .optional(),
};
const directSource = {
  sourceUrl: captureAcquisition.shape.requestedUrl,
  festivalSlug: z.string().min(1).max(100),
  editionYear: z.int().min(2000).max(2099),
};
const lineupAuthority = z.strictObject({
  ...directSource,
  ...lineupScope,
}) satisfies z.ZodType<ProgramLineupAuthority>;
const datesAuthority = z.strictObject({ ...directSource, ...datesScope });
const candidateAuthority = z
  .strictObject({
    ...directSource,
    ...candidateScope,
  })
  .refine(matchesCandidateFields) satisfies z.ZodType<
  ProgramCandidateAuthority & { profile: "candidate" }
>;
const cardAuthority = z.strictObject({ ...directSource, ...cardScope });
export const programArchivePredecessor = z.strictObject({
  revision: recipeRevision,
  pairSha256: digest,
});
export type ProgramArchivePredecessor = z.infer<typeof programArchivePredecessor>;
const selectionProof = z.union([
  z.object({ ...proofFields, authority: lineupAuthority }),
  z.object({ ...proofFields, authority: cardAuthority }),
  z.object({ ...proofFields, authority: datesAuthority, authorityAuditId: id }),
  z
    .object({
      ...proofFields,
      authority: candidateAuthority,
      authorityAuditId: id,
      initialDiagnostic: z.literal(true).optional(),
      optionalHtml: programHtmlDiscovery.optional(),
      archivePredecessor: programArchivePredecessor.optional(),
    })
    .refine(
      ({ authority, controlCapture, initialDiagnostic, archivePredecessor }) =>
        (!initialDiagnostic || (isArchiveProgramScope(authority) && !controlCapture)) &&
        (!authority.evidenceAuthority.storedVerification?.diagnosticOnly || !!controlCapture) &&
        (!archivePredecessor || isArchiveProgramScope(authority)),
    ),
]);
export type ProgramAuthority =
  | z.infer<typeof lineupAuthority>
  | z.infer<typeof datesAuthority>
  | ProgramCardLineupAuthority
  | z.infer<typeof candidateAuthority>;

type SelectedProgram = StoredProgramDraft & { programAuthority: ProgramAuthority };

export function hasVerifiedPageRoster({ binding, programAuthority: authority }: SelectedProgram) {
  if (!binding.pageSequence || !("profile" in authority) || authority.profile !== "candidate")
    return false;
  const proof = authority.evidenceAuthority.storedVerification;
  const roster = (fields: readonly string[]) =>
    fields.length === 2 && fields.includes("lineup") && fields.includes("status");
  return Boolean(
    proof?.completeCandidate?.pageSequence &&
    !proof.reviewOnly &&
    roster(authority.allowedFields) &&
    roster(proof.completeCandidate.requiredFields) &&
    proof.documentRoles?.status === "entry" &&
    /^page-[1-9]\d*$/.test(proof.documentRoles.lineup ?? ""),
  );
}

/** Additive edition announcements with independently witnessed ordinary admission. */
export function hasVerifiedFestivalProgram({
  binding,
  programAuthority: authority,
}: SelectedProgram) {
  if (!binding.pageSequence || inventoryRoute(binding.pageSequence) || !("profile" in authority))
    return false;
  const proof = authority.evidenceAuthority.storedVerification;
  const roles = proof?.documentRoles;
  const complete = proof?.completeCandidate;
  if (!complete?.pageSequence || proof?.reviewOnly || !roles) return false;
  const required = ["startDate", "endDate", "headliners", "lineup", "status"] as const;
  return (
    authority.allowedFields.length === required.length + 2 &&
    required.every((field) => complete.requiredFields.includes(field) && roles[field]) &&
    roles.startDate === roles.endDate &&
    roles.ticketStatus === roles.ticketsUrl &&
    /^(pages|page-[1-9]\d*)$/.test(roles.ticketStatus ?? "") &&
    authority.allowedFields.includes("ticketsUrl") &&
    authority.allowedFields.includes("ticketStatus")
  );
}

export function matchesProgramDocumentAuthority(
  { binding, recipe }: StoredProgramDraft,
  authority: { evidenceAuthority?: z.infer<typeof programCandidateEvidenceAuthority> },
) {
  const { evidenceAuthority } = authority;
  const verification = evidenceAuthority?.storedVerification;
  if (
    verification?.diagnosticOnly &&
    (recipe.verificationExecution || !isDirectDiagnosticEntry(binding))
  )
    return false;
  if (binding.pageSequence || verification?.completeCandidate?.pageSequence)
    return (
      !!recipe.verification &&
      !recipe.verificationExecution &&
      matchesStoredVerificationRoles(binding, verification)
    );
  if (binding.linkedHtmlChain)
    return (
      recipe.verificationExecution === "perDocument" &&
      matchesStoredVerificationRoles(binding, verification)
    );
  if (verification?.completeCandidate && recipe.verificationExecution) return false;
  if (
    verification &&
    binding.entryFetchPath &&
    !binding.registeredFetchUrl &&
    !verification.completeCandidate
  )
    return false;
  const roleProof = Boolean(
    verification?.completeCandidate ||
    recipe.verificationExecution ||
    binding.linkedHtml ||
    binding.registeredFetchUrl,
  );
  return (
    nativeProgramDocumentCount(binding) !== undefined &&
    Boolean(binding.linkedText) === Boolean(evidenceAuthority?.linkedText) &&
    Boolean(verification?.documentRoles) === roleProof &&
    matchesStoredVerificationRoles(binding, verification)
  );
}

export function programAuthorityReceipt(authority: ProgramAuthority) {
  if ("cardPair" in authority) {
    const { cardPair: _pair, ...preserved } = authority;
    return preserved;
  }
  return authority;
}

export function programCatalogueVersion(scope: {
  allowedFields: readonly string[];
  profile?: "candidate";
}) {
  if (scope.profile === "candidate")
    return ["city", ...editionFactKinds].some((field) => scope.allowedFields.includes(field))
      ? 5
      : 4;
  return scope.allowedFields[0] === "lineup" ? 3 : 4;
}

export const programSelectionReceiptKey = "selectionIntentProgramV1";
export const recipeSelectionAction = "importer.recipe.selection.changed";

const registration = z.strictObject({
  editionId: id,
  revision: recipeRevision,
  programSha256: digest,
});
const approvalDocument = z.object({
  url: z.string(),
  observedAt: captureTimestamp,
  sha256: digest,
});
const receipt = z.object({
  revision: recipeRevision,
  generation: z.int().positive(),
  editionId: id,
  documents: z.array(approvalDocument).min(1).max(MAX_SEQUENCE_PAGES),
  programProof: selectionProof,
});
const programmedIntent = z.object({ [programSelectionReceiptKey]: digest });
const blocked = (reason: string) => ({ status: "blocked" as const, reason });

export function programPairSha256(draft: StoredProgramDraft) {
  return sha256Text(JSON.stringify({ binding: draft.binding, recipe: draft.recipe }));
}

export async function readProgramCardWitness(
  tx: Prisma.TransactionClient,
  sourceId: string,
  program: StoredProgramDraft,
  reference: ProgramCardWitnessRef,
) {
  if (reference.revision >= program.revision) return null;
  const draft = await tx.importerRecipeDraft.findUnique({
    where: { sourceId_revision: { sourceId, revision: reference.revision } },
    select: { editionId: true, binding: true, recipe: true },
  });
  if (!draft || draft.editionId !== program.editionId) return null;
  const pair = readSealedRecipePair(draft.binding, draft.recipe, reference.pairSha256);
  if (
    !pair ||
    pair.binding.origin !== program.binding.origin ||
    pair.binding.entryPath !== program.binding.entryPath ||
    pair.binding.editionYear !== program.binding.editionYear ||
    pair.binding.documentPaths.length !== 1 ||
    pair.recipe.steps[0].lineupCardInterval?.reviewPolicy !== "additive"
  )
    return null;
  return pair;
}

export async function readProgramSelectionSource(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
) {
  const { editionYear, origin, entryPath } = draft.binding;
  const source = await tx.festivalSource.findFirst({
    where: {
      id: sourceId,
      enabled: true,
      editionId: draft.editionId,
      editionYear,
      url: origin + entryPath,
      parserKey: { not: null },
      cadenceSeconds: { gt: 0 },
      configurationBackfilledAt: { not: null },
      edition: { ...importedEditionWhere, year: editionYear },
    },
    select: {
      id: true,
      editionId: true,
      editionYear: true,
      url: true,
      festivalSlug: true,
      festivalId: true,
      parserKey: true,
      strategies: true,
      edition: { select: { festivalId: true } },
      festival: { select: { slug: true, city: true, countryCode: true, officialUrl: true } },
      fetchUrl: true,
      followLinkPattern: true,
      requestHeaders: true,
    },
  });
  if (
    !source ||
    source.festivalId !== source.edition?.festivalId ||
    !matchesProgramSourceTransport(source, draft.binding)
  )
    return null;
  return {
    identity: { sourceUrl: source.url, festivalSlug: source.festivalSlug, editionYear },
    scopeKey: recipeSourceAuthorityKey(source, draft.revision, draft),
    directManual: isArchiveWatchSource(source),
    festival: source.festival,
  };
}

export function approvedVerification(scope: {
  allowedFields: readonly string[];
  evidenceAuthority?: z.infer<typeof programCandidateEvidenceAuthority>;
}) {
  const facts = editionFactsIn(scope.evidenceAuthority ?? {})?.value;
  return facts
    ? { sha256: facts.sha256, reviewOnly: true as const }
    : scope.evidenceAuthority?.storedVerification;
}

export function draftVerificationSha256(draft: StoredProgramDraft) {
  return draft.recipe.verification === undefined
    ? undefined
    : sha256Text(draft.recipe.verification);
}

/** Name what changed on the festival since its edition facts were approved, in fixed words only. */
export function changedEditionFactScope(
  { festival }: NonNullable<Awaited<ReturnType<typeof readProgramSelectionSource>>>,
  scope: ProgramAuthority | ProgramSelectionEvidence,
) {
  const approved = "profile" in scope && editionFactsIn(scope.evidenceAuthority)?.value;
  if (!approved || !festival) return [];
  return [
    ...(festival.city === approved.city ? [] : ["city"]),
    ...(festival.countryCode === approved.countryCode ? [] : ["country"]),
    ...(officialSiteHost(festival.officialUrl) === approved.organizerHost ? [] : ["official host"]),
  ];
}

export async function matchesProgramSourceAuthority(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readProgramSelectionSource>>>,
  auditId: string,
  scope: ProgramAuthority | ProgramSelectionEvidence,
) {
  const review = await readRecipeSourceAuthority(tx, source.scopeKey);
  const verification = approvedVerification(scope);
  if (review?.id !== auditId || verification?.sha256 !== source.scopeKey.verificationSha256)
    return false;
  if (!("profile" in scope)) return recordsCompleteDateAuthority(review);
  const facts = editionFactsIn(scope.evidenceAuthority);
  const { storedVerification } = scope.evidenceAuthority;
  if (storedVerification?.diagnosticOnly)
    return (
      !scope.allowedFields.length &&
      review.review.fields.includes("diagnostic") &&
      // The lifecycle review accepts a pause from the official page of the festival only.
      (!storedVerification.proposePause ||
        source.festival?.officialUrl === source.identity.sourceUrl)
    );
  if (facts) {
    const { kind, value } = facts;
    const { fields, effects, transport } = review.review;
    return (
      source.directManual &&
      source.scopeKey.editionId === value.editionId &&
      source.festival?.slug === source.identity.festivalSlug &&
      !changedEditionFactScope(source, scope).length &&
      transport === "directEntry" &&
      fields.length === 1 &&
      fields[0] === kind &&
      effects.length === 2 &&
      effects.includes("manualReview") &&
      effects.includes("publication")
    );
  }
  if (isArchiveProgramScope(scope))
    return source.directManual && recordsCompleteArchiveAuthority(review);
  if (isChainedHtmlProgramScope(scope))
    return recordsCompleteCandidateAuthority(
      review,
      scope.allowedFields,
      "composedDocuments",
      verification?.reviewArtistCreation ? "partialArtistCreation" : "partialAnnouncement",
    );
  if (
    verification?.completeCandidate &&
    hasStoredVerificationChild(verification) &&
    !review.review.fields.includes("ordinaryAdmission")
  )
    return false;
  if (
    review.review.fields.includes("ticketStatus") !==
    Boolean(scope.evidenceAuthority.stockStatement)
  )
    return false;
  return recordsCompleteCandidateAuthority(
    review,
    scope.allowedFields,
    scope.evidenceAuthority.linkedText || hasLinkedVerificationRole(verification)
      ? "composedDocuments"
      : "directEntry",
    reviewsUndatedAnnouncement(verification)
      ? "undatedAnnouncement"
      : verification?.reviewRosterAdditions
        ? "rosterAdditions"
        : verification?.reviewOnly === true,
  );
}

export async function matchesProgramRegistration(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
  auditId: string,
) {
  const audit = await tx.adminAuditEntry.findUnique({
    where: {
      id: auditId,
      resourceKey: sourceId,
      action: "importer.recipe.draft.registered",
      actorId: { not: null },
      actorLabel: "importer-recipe-operator",
    },
    select: { afterValue: true },
  });
  const result = registration.safeParse(audit?.afterValue);
  return (
    result.success &&
    result.data.editionId === draft.editionId &&
    result.data.revision === draft.revision &&
    result.data.programSha256 === draft.programSha256
  );
}

/** Name the rule that keeps a parser with an admission document from selection without proven tickets. */
export function ordinaryAdmissionRefusal(
  { linkedHtmlChain, pageSequence }: StoredProgramDraft["binding"],
  scope: ProgramSelectionEvidence | ProgramAuthority,
  candidate: { ticketSupplement?: unknown; warnings: readonly string[] },
) {
  const required =
    isRequiredHtmlProgramScope(scope) || linkedHtmlChain || inventoryRoute(pageSequence);
  return required && (!candidate.ticketSupplement || candidate.warnings.length)
    ? "Executable recipe selection requires verified ordinary admission"
    : undefined;
}

export async function prepareProgramSelection(
  draft: StoredProgramDraft,
  approval: ProgramSelectionEvidence,
  source: z.infer<z.ZodObject<typeof directSource>>,
  captures: readonly Capture[],
  baseline: RecipeCatalogueContext,
  checkedAt: string,
  cardPair?: ProgramCardPair | null,
  initialCardSelection = false,
) {
  const chain = draft.binding.linkedHtmlChain;
  if (chain && (!approval || !isChainedHtmlProgramScope(approval)))
    return blocked("Executable recipe with chained HTML requires reviewed activation support");
  if (draft.binding.entryMaxBytes !== undefined && !isArchiveProgramScope(approval))
    return blocked("Executable recipe with a larger entry requires reviewed activation support");
  if (
    (requiredProgramHtmlChild(draft.binding) || draft.binding.ticketSupplement) &&
    (!approval || !isRequiredHtmlProgramScope(approval))
  )
    return blocked(
      "Executable recipe with a required HTML child requires reviewed activation support",
    );
  const verification = approvedVerification(approval);
  if (
    verification?.sha256 !== draftVerificationSha256(draft) ||
    (verification &&
      (draft.binding.linkedText ||
        (draft.binding.linkedHtml && !matchesStoredVerificationRoles(draft.binding, verification))))
  )
    return blocked("Executable recipe verification does not match the reviewed direct source");
  if (
    baseline.version !== programCatalogueVersion(approval) ||
    jsonDigest(baseline) !== approval.baselineSha256
  )
    return blocked("Executable recipe catalogue baseline changed");
  const linkedText = draft.binding.linkedText;
  if (
    !matchesProgramDocumentAuthority(draft, "profile" in approval ? approval : {}) ||
    (isArchiveProgramScope(approval) && (linkedText || draft.binding.linkedHtml || chain)) ||
    !validNativeProgramCount(draft.binding, captures.length) ||
    captures[0].format !== "html" ||
    !captures[0].body.trim() ||
    draft.programSha256 !== approval.programSha256
  )
    return blocked(
      linkedText
        ? "Executable recipe requires the exact approved linked text pair"
        : chain
          ? "Executable recipe requires the exact approved chained HTML captures"
          : "Executable recipe requires one exact approved HTML document",
    );
  if (
    approval.expiresAt <= checkedAt ||
    captures.some(
      ({ observedAt }) =>
        observedAt > checkedAt ||
        Date.parse(approval.expiresAt) - Date.parse(observedAt) > MAX_RECIPE_CAPTURE_RETENTION_MS,
    )
  )
    return blocked("Executable recipe selection capture has expired or is outside retention");

  let sealed;
  let chainProof: ProgramHtmlChainProof | undefined;
  try {
    if (chain || selectedProgramLink(draft.binding) || draft.binding.pageSequence)
      chainProof = await proveProgramHtmlChainCaptures(draft.binding, captures);
    sealed = prepareProgramCaptureSet(
      draft.binding,
      draft.recipe,
      captures,
      approval.expiresAt,
      approval.acquisition,
      undefined,
      chainProof,
    );
  } catch {
    return blocked("Invalid executable recipe selection transport");
  }
  if (sealed.sha256 !== approval.manifestSha256)
    return blocked("Invalid executable recipe selection manifest");
  const input = programCaptureInput(draft.binding, sealed.captures, chainProof);
  const { result, verification: witness } = await runStoredProgram(draft, input);
  if (result.status !== "parsed" || jsonDigest(result.value) !== approval.outputSha256)
    return blocked("Executable recipe output differs from the reviewed output");

  if (
    draft.binding.entryFetchPath &&
    (!("profile" in approval) || approval.evidenceAuthority.stockStatement)
  )
    return blocked("The executable source scope requires its registered entry document");

  if ("profile" in approval) {
    const {
      allowedFields,
      profile,
      evidenceAuthority,
      acquisition: _acquisition,
      ...pins
    } = approval;
    const authority = { ...source, profile, allowedFields, evidenceAuthority };
    if (serializeCapturedProgramResult({ result, verification: witness }) === null)
      return blocked("Executable recipe result exceeds its capture limit");
    const proof = verifyProgramCandidateEvidence(
      result.value,
      input.documents,
      authority,
      baseline,
      draft.binding,
      witness,
    );
    if (proof.status === "blocked") return blocked(proof.reason);
    if (
      proof.status === "diagnostic" &&
      !evidenceAuthority.archiveOnly &&
      !evidenceAuthority.storedVerification?.diagnosticOnly
    )
      return blocked("Candidate cannot authorize selection");
    if (
      reviewsDatedAnnouncement(evidenceAuthority.storedVerification) &&
      !matchesDatedAnnouncement(baseline, proof.candidate)
    )
      return blocked("Dated partial announcement does not match the reviewed edition");
    if (
      chain &&
      (!("announcementInterval" in proof) ||
        !matchesProgramAnnouncementInterval(baseline, proof.announcementInterval))
    )
      return blocked("Executable announcement interval does not match the reviewed edition");
    const refusal = ordinaryAdmissionRefusal(draft.binding, approval, proof.candidate);
    if (refusal) return blocked(refusal);
    return {
      status: "verified" as const,
      documents: sealed.manifest.documents,
      ...(chainProof && { chainProof }),
      ...(evidenceAuthority.stockStatement &&
        proof.status === "verified" &&
        baseline.version === 4 &&
        proof.fields.length === 1 &&
        proof.fields[0] === "ticketStatus" &&
        proof.candidate.warnings.length === 0 &&
        proof.candidate.ticketStatus?.toUpperCase() === baseline.tickets.ticketStatus && {
          unchangedStockStatement: true as const,
        }),
      programProof: {
        ...pins,
        pairSha256: sealed.manifest.pairSha256,
        authority,
        ...(optionalProgramHtml(draft.binding) && { optionalHtml: sealed.manifest.linkedHtml }),
        ...(proof.status === "diagnostic" &&
          evidenceAuthority.archiveOnly && { initialDiagnostic: true as const }),
      },
    };
  }

  if ("authorityAuditId" in approval && baseline.version === 4) {
    const { allowedFields, acquisition: _acquisition, ...pins } = approval;
    const authority = { ...source, allowedFields };
    const proof = verifyProgramDateEvidence(result.value, input.documents[0], authority);
    if (proof.status === "blocked") return proof;
    const review = projectDateReview(proof.observation, source.sourceUrl, baseline);
    if (review.status === "blocked") return review;
    return {
      status: "verified" as const,
      documents: sealed.manifest.documents,
      programProof: {
        ...pins,
        pairSha256: sealed.manifest.pairSha256,
        authority,
        observation: proof.observation,
      },
    };
  }
  if (baseline.version !== 3 || (!("artistPathPrefix" in approval) && !("cardWitness" in approval)))
    return blocked("Executable recipe selection has an invalid publication scope");
  if (
    "cardWitness" in approval &&
    initialCardSelection &&
    readProgramCardLineupProposal(result.value)?.sourceProof.locators
  )
    return blocked("Executable recipe changed the reviewed card locators");

  const { allowedFields, acquisition: _acquisition, ...submitted } = approval;
  const {
    version,
    registrationAuditId,
    expiresAt,
    programSha256,
    manifestSha256,
    baselineSha256,
    outputSha256,
  } = submitted;
  const pins = {
    version,
    registrationAuditId,
    expiresAt,
    programSha256,
    manifestSha256,
    baselineSha256,
    outputSha256,
  };
  const authority =
    "cardWitness" in submitted
      ? { ...source, allowedFields, cardWitness: submitted.cardWitness }
      : {
          ...source,
          allowedFields,
          artistPathPrefix: submitted.artistPathPrefix,
          continuationText: submitted.continuationText,
        };
  const proof =
    "cardWitness" in authority
      ? cardPair &&
        verifyProgramCardLineupEvidence(result.value, input.documents[0], {
          ...authority,
          cardPair,
        })
      : verifyProgramLineupEvidence(result.value, input.documents[0], authority);
  if (!proof) return blocked("Executable lineup card witness is unavailable");
  if (proof.status === "blocked") return proof;
  const interval = verifyScopedLineupInterval(proof.observation, source.sourceUrl, baseline);
  if (interval.status === "blocked") return interval;
  return {
    status: "verified" as const,
    documents: sealed.manifest.documents,
    programProof: {
      ...pins,
      pairSha256: sealed.manifest.pairSha256,
      authority,
      observation: proof.observation,
    },
  };
}

/** Rebuild the protected scope from one matching selection audit, also for historical replay. */
export async function readProgramSelectionProof(
  tx: Prisma.TransactionClient,
  sourceId: string,
  draft: StoredProgramDraft,
  generation: number,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      actorId: { not: null },
      actorLabel: "importer-recipe-operator",
      action: recipeSelectionAction,
      resourceKey: sourceId,
      afterValue: { path: ["generation"], equals: generation },
    },
    select: { id: true, afterValue: true, metadata: true, createdAt: true },
    take: 2,
  });
  const parsed = receipt.safeParse(audit?.afterValue);
  if (!audit || duplicate || !parsed.success || !programmedIntent.safeParse(audit.metadata).success)
    return null;
  const {
    revision,
    editionId,
    documents: [document, child, terminal],
    programProof,
  } = parsed.data;
  const { authority } = programProof;
  const chain = draft.binding.linkedHtmlChain;
  const follow = followProgramHtmlChild(draft.binding);
  const tickets = ticketDocumentRoutes(draft.binding);
  const optional = optionalProgramHtml(draft.binding);
  const discovery = "optionalHtml" in programProof ? programProof.optionalHtml : undefined;
  const urls = programHtmlUrls(draft.binding, discovery);
  const sequence = draft.binding.pageSequence;
  const inventory = inventoryRoute(sequence);
  const childPath =
    draft.binding.linkedText?.documentPath ??
    requiredProgramHtmlChild(draft.binding)?.targetPath ??
    chain?.first.targetPath;
  if (
    revision !== draft.revision ||
    parsed.data.generation !== generation ||
    editionId !== draft.editionId ||
    programProof.programSha256 !== draft.programSha256 ||
    programProof.pairSha256 !== programPairSha256(draft) ||
    approvedVerification(authority)?.sha256 !== draftVerificationSha256(draft) ||
    authority.sourceUrl !== draft.binding.origin + draft.binding.entryPath ||
    authority.editionYear !== draft.binding.editionYear ||
    document.url !== authority.sourceUrl ||
    (draft.binding.entryMaxBytes !== undefined && !isArchiveProgramScope(authority)) ||
    (isArchiveProgramScope(authority) &&
      (draft.binding.linkedText || draft.binding.linkedHtml || chain)) ||
    !matchesProgramDocumentAuthority(draft, "profile" in authority ? authority : {}) ||
    !validNativeProgramCount(draft.binding, parsed.data.documents.length) ||
    (sequence &&
      ((inventory && parsed.data.documents.at(-1)?.url !== inventory.url) ||
        new Set(parsed.data.documents.map((item) => item.url)).size !==
          parsed.data.documents.length ||
        parsed.data.documents.some(
          ({ url, observedAt }, index) =>
            (index > 0 && !pageFormat(draft.binding.origin, sequence.routes, url)) ||
            observedAt > audit.createdAt.toISOString() ||
            (index > 0 && observedAt < parsed.data.documents[index - 1].observedAt),
        ))) ||
    !!optional !== !!discovery ||
    (optional &&
      (!urls ||
        urls.length !== parsed.data.documents.length ||
        parsed.data.documents.some(({ url }, index) => url !== urls[index]))) ||
    (child &&
      !sequence &&
      ((!optional &&
        (follow
          ? !matchesProgramHtmlTarget(draft.binding, follow, child.url)
          : child.url !== (tickets?.[1].url ?? draft.binding.origin + childPath))) ||
        child.observedAt < document.observedAt ||
        child.observedAt > audit.createdAt.toISOString())) ||
    (terminal &&
      !sequence &&
      (!child ||
        (tickets
          ? terminal.url !== tickets[2]?.url
          : !optional && !chainedProgramHtmlTargetPath(draft.binding, terminal.url)) ||
        terminal.observedAt < child.observedAt ||
        terminal.observedAt > audit.createdAt.toISOString())) ||
    document.observedAt > audit.createdAt.toISOString() ||
    audit.createdAt.toISOString() >= programProof.expiresAt ||
    !(await matchesProgramRegistration(tx, sourceId, draft, programProof.registrationAuditId))
  )
    return null;
  if ("archivePredecessor" in programProof && programProof.archivePredecessor) {
    const predecessor = programProof.archivePredecessor;
    const prior = await tx.importerRecipeDraft.findUnique({
      where: { sourceId_revision: { sourceId, revision: predecessor.revision } },
      select: { editionId: true, binding: true, recipe: true },
    });
    const pair = prior && readSealedRecipePair(prior.binding, prior.recipe, predecessor.pairSha256);
    if (
      predecessor.revision === draft.revision ||
      prior?.editionId !== draft.editionId ||
      !pair?.recipe.steps[0].archiveWatch ||
      recipeEntryFetchUrl(pair.binding) !== recipeEntryFetchUrl(draft.binding)
    )
      return null;
  }
  const capture = {
    selectionAuditId: audit.id,
    documentSha256: document.sha256,
    observedAt: document.observedAt,
  };
  if ("cardWitness" in authority) {
    const cardPair = await readProgramCardWitness(tx, sourceId, draft, authority.cardWitness);
    if (!cardPair) return null;
    return { ...programProof, authority: { ...authority, cardPair }, ...capture };
  }
  return { ...programProof, authority, ...capture };
}

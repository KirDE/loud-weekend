import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database, DatabaseReader } from "../database.ts";
import { z } from "zod";
import { isDuplicate } from "../database-errors.ts";
import { isOnOfficialSite } from "../official-site.ts";
import { isPrismaSerializationConflict } from "../prisma-errors.ts";
import { readSubmissionEditionLink } from "../submission-edition-link.ts";
import { submissionDigest, submissionFingerprint } from "../submission-fingerprint.ts";
import {
  checkNewFestival,
  newFestivalEvidence,
  readNewFestivalDraft,
  reviewNewFestival,
} from "../submission-new-festival.ts";
import { programCandidateField } from "./recipe-program/candidate-result.ts";
import {
  hasLinkedVerificationRole,
  storedVerificationAuthority,
  verifyRoleBoundStoredCandidate,
} from "./recipe-program/stored-verification.ts";
import {
  changeRecipeActivation,
  RecipeSelectionConflictError,
  RecipeSelectionInputError,
} from "./recipes/activation.ts";
import { readRecipeCatalogueContext } from "./recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  RecipeNotApplicableError,
  registerRecipeDraft,
  requireRecipeAdministrator,
  validateStoredRecipeDraft,
} from "./recipes/drafts.ts";
import { jsonDigest } from "./recipes/json-digest.ts";
import { readRegistrationAuditId } from "./recipes/drafts.ts";
import { createNativeRecipeRequest } from "./recipes/native-transport.ts";
import { observeRecipeDraft } from "./recipes/observe-draft.ts";
import { programCatalogueVersion } from "./recipes/program-selection.ts";
import { recipeRevision, RecipeTargetError, requiredProgramHtmlChild } from "./recipes/schema.ts";
import { recipeSourceAuthorityKey } from "./recipes/source-authority.ts";
import { registerRecipeSource, registerSourceInput } from "./recipes/source-move.ts";
import type { FestivalCandidate } from "./types.ts";

export const onboardingAction = "importer.festival.onboarded";
const noLegacyCommit = "0".repeat(40);

export const onboardFestivalInput = z.strictObject({
  operation: z.literal("onboardFestival"),
  festival: newFestivalEvidence,
  editionYear: z.int().min(2000).max(2099),
  source: registerSourceInput.pick({ url: true, refreshPolicy: true }),
  recipe: z.strictObject({
    binding: z.unknown(),
    recipe: z.unknown(),
    draftRevision: recipeRevision.optional(),
    documentRoles: z.unknown(),
    completeCandidate: z.unknown(),
  }),
  reason: registerSourceInput.shape.reason,
  /** Set by the relay of the onboarding key, so the audit separates that key from other administrators. */
  access: z.literal("festival-onboarding").optional(),
});
type Command = z.infer<typeof onboardFestivalInput>;

class OnboardingRefusal extends Error {
  readonly reason: string;
  constructor(reason: string, detail = "") {
    super(detail);
    this.reason = reason;
  }
}

function refuse(reason: string, detail?: string): never {
  throw new OnboardingRefusal(reason, detail);
}

/** Name the step that the existing rules refused. These errors have fixed sentences. */
async function step<T>(reason: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof RecipeSelectionConflictError ||
      error instanceof RecipeSelectionInputError ||
      error instanceof RecipeNotApplicableError
    )
      refuse(reason, error.message);
    throw error;
  }
}

/** Check everything that needs neither the database nor the official page. */
function readRecipe({ festival, editionYear, source, recipe }: Command) {
  let draft;
  let storedVerification;
  try {
    draft = validateStoredRecipeDraft(recipe.binding, recipe.recipe, recipe.draftRevision);
    if (!draft.recipe.verification || !recipe.completeCandidate)
      return refuse(
        "invalidRecipe",
        "A program with a verifier and a complete candidate is needed",
      );
    storedVerification = storedVerificationAuthority.parse({
      sha256: submissionDigest(draft.recipe.verification),
      documentRoles: recipe.documentRoles,
      completeCandidate: recipe.completeCandidate,
    });
  } catch (error) {
    if (error instanceof RecipeTargetError) refuse("invalidRecipe", error.message);
    if (!(error instanceof z.ZodError)) throw error;
    const [{ path, message }] = error.issues;
    refuse("invalidRecipe", [path.join("."), message].filter(Boolean).join(": "));
  }
  const { binding } = draft;
  if (binding.editionYear !== editionYear || editionYear < new Date().getUTCFullYear())
    refuse(
      "wrongEdition",
      "The recipe and the request need the same year, this one or a later one",
    );
  if (
    binding.origin + binding.entryPath !== source.url ||
    !isOnOfficialSite(source.url, festival.officialUrl)
  )
    refuse("wrongSource", "The recipe has to start at the source page on the official host");
  const allowedFields = programCandidateField.options.filter(
    (field) => storedVerification.documentRoles?.[field],
  );
  // The database guard of a declared page refuses the stored checks of a recipe that also reads the city.
  if (allowedFields.includes("city") && requiredProgramHtmlChild(binding)?.maxBytes)
    refuse("invalidRecipe", "A recipe that reads the city cannot set maxBytes for a required page");
  return { draft, allowedFields, storedVerification };
}
type Recipe = ReturnType<typeof readRecipe>;

const formEntry = z.object({ source: z.literal("public-form") });

/**
 * Find the submission that decides here. A rejected entry of the public form does not. The form still finds
 * it by its unique fingerprint, so the operation derives another one from it for a submission of its own.
 */
async function readSubmission(tx: DatabaseReader, { festival, editionYear }: Command) {
  const find = (fingerprint: string) =>
    tx.orm.public.FestivalSubmission.where({ fingerprint })
      .include("audit", (audit) =>
        audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
      )
      .first();
  const shared = submissionFingerprint(festival.name, editionYear, festival.officialUrl);
  const submission = await find(shared);
  // The first audit entry tells the origin.
  if (
    submission?.status !== "REJECTED" ||
    !formEntry.safeParse(submission.audit[0]?.detail).success
  )
    return { submission, fingerprint: shared };
  const fingerprint = submissionDigest(`onboarding|${shared}`);
  const rejectedSubmission = submission.publicReference;
  return { submission: await find(fingerprint), fingerprint, rejectedSubmission };
}

/** Find the festival of an earlier call, or prove that the catalogue does not have it. */
function readProgress(database: Database, command: Command, actorId: string) {
  const { festival, editionYear } = command;
  return database.transaction(async (tx) => {
    await requireRecipeAdministrator(tx, actorId);
    const found = await readSubmission(tx, command);
    const { submission } = found;
    if (submission?.status === "PENDING") refuse("submissionPending", submission.publicReference);
    if (submission?.status === "REJECTED") refuse("submissionRejected", submission.publicReference);
    const link = submission && readSubmissionEditionLink(submission.audit);
    if (link) {
      const draft = readNewFestivalDraft(submission.audit);
      if (!draft) refuse("duplicateFestival", link.slug);
      for (const field of ["slug", "name", "countryCode", "city", "officialUrl"] as const)
        if (draft[field] !== festival[field])
          refuse("identityChanged", `${field} of ${link.slug} differs from the first call`);
      return { ...found, editionId: link.editionId };
    }
    const checked = await checkNewFestival(
      tx,
      { officialUrl: submission?.officialUrl ?? festival.officialUrl, editionYear },
      festival,
      { hidden: true },
    );
    if (checked.refused) refuse(checked.refused);
    if (checked.candidates.length)
      refuse("duplicateFestival", checked.candidates.map(({ slug }) => slug).join(", "));
    return { ...found, editionId: undefined };
  });
}

/** Read the official page as the importer does and require a first observation that needs no review. */
async function observe(
  database: Database,
  { festival, editionYear, source }: Command,
  { draft, allowedFields, storedVerification }: Recipe,
  requestForBinding: typeof createNativeRecipeRequest,
) {
  const observed = await observeRecipeDraft(database, draft, requestForBinding);
  if (observed.status === "refused") return refuse(observed.reason, observed.detail);
  const { binding } = draft;
  const { input, sealed, acquisition, expiresAt, result, verification } = observed;
  const proposal = z.object({ candidate: z.unknown() }).safeParse(result.value);
  const proof = verifyRoleBoundStoredCandidate(
    proposal.data?.candidate,
    input.documents,
    binding,
    {
      sourceUrl: source.url,
      festivalSlug: festival.slug,
      editionYear,
      allowedFields,
      evidenceAuthority: { storedVerification },
    },
    verification,
  );
  if (proof.status === "blocked") return refuse("recipeUnproven", proof.reason);
  const candidate: FestivalCandidate = proof.candidate;
  if (proof.status !== "verified" || candidate.warnings.length)
    refuse("needsReview", candidate.warnings[0]);
  if (!candidate.startDate || !candidate.endDate)
    refuse("needsReview", "The page does not prove the dates of the edition");
  // The importer never changes the city of a festival without a review.
  if (candidate.city !== undefined && candidate.city !== festival.city)
    refuse("needsReview", "The request needs the same city as the page");
  return { sealed, acquisition, expiresAt, outputSha256: jsonDigest(result.value) };
}

/** Store the evidence as an approved submission and create the festival with a hidden edition from it. */
async function createFestival(
  database: Database,
  { festival, editionYear, reason, access }: Command,
  actorId: string,
  { submission, fingerprint, rejectedSubmission }: Awaited<ReturnType<typeof readSubmission>>,
) {
  const reference = submission?.publicReference ?? randomBytes(18).toString("base64url");
  if (!submission)
    await database.transaction(async (tx) => {
      const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
      const { id: submissionId } = await FestivalSubmission.select("id").create({
        publicReference: reference,
        fingerprint,
        name: festival.name,
        editionYear,
        officialUrl: festival.officialUrl,
        submitterHash: submissionDigest(actorId),
        status: "APPROVED",
        reviewedAt: new Date(),
        reviewedById: actorId,
        reviewNote: reason,
      });
      await FestivalSubmissionAudit.create({
        submissionId,
        action: "APPROVED",
        actorId,
        detail: {
          source: access ?? "administrator",
          ...(rejectedSubmission && { rejectedSubmission }),
        },
      });
    });
  const hidden = { hidden: true };
  const stage = { action: "stage" as const, ...festival };
  const staged = await reviewNewFestival(database, reference, stage, actorId, hidden);
  if (staged?.state !== "staged") return refuse("concurrentChange");
  const publish = { action: "publish" as const, draftId: staged.draft.id };
  const linked = await reviewNewFestival(database, reference, publish, actorId, hidden);
  if (linked?.state !== "linked") return refuse("concurrentChange");
  return linked.link.editionId;
}

/** Register the draft once. A stored revision is immutable, so other content needs a newer revision. */
async function registerDraft(
  database: Database,
  scope: { sourceId: string; editionId: string; actorId: string },
  { binding, recipe, revision }: Recipe["draft"],
) {
  const { sourceId } = scope;
  const stored = await database.orm.public.ImporterRecipeDraft.where({ sourceId, revision })
    .select("binding", "recipe")
    .first();
  if (!stored)
    await step("draftConflict", () =>
      registerRecipeDraft(database, { ...scope, draftRevision: revision }, binding, recipe),
    );
  else if (!isDeepStrictEqual(stored, JSON.parse(JSON.stringify({ binding, recipe }))))
    refuse("draftConflict", `Revision ${revision} has other content. Use a newer revision`);
  return readRegistrationAuditId(database, sourceId, revision);
}

/** Select the recipe with the pages of this call as its evidence. The existing rules check it again. */
async function selectRecipe(
  database: Database,
  { festival, editionYear, source: page, reason }: Command,
  { draft, allowedFields, storedVerification }: Recipe,
  scope: { sourceId: string; editionId: string; actorId: string },
  observed: Awaited<ReturnType<typeof observe>>,
) {
  const { sourceId, editionId, actorId } = scope;
  const { revision, programSha256 } = draft;
  const { sealed, acquisition, expiresAt, outputSha256 } = observed;
  const registrationAuditId = await registerDraft(database, scope, draft);
  const source = await database.orm.public.FestivalSource.where({ id: sourceId }).firstOrThrow();
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    revision,
    draft,
  );
  const has = (...fields: typeof allowedFields) =>
    fields.some((field) => allowedFields.includes(field));
  const admission = allowedFields.includes("ticketsUrl") && allowedFields.includes("ticketStatus");
  const { id: authorityAuditId } = await step("selectionRefused", () =>
    recordRecipeSourceAuthority(database, {
      sourceId,
      revision,
      actorId,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        verificationSha256,
        legacyCommitSha: noLegacyCommit,
        inventoryEvidenceSha256: jsonDigest({ festival, editionYear, page }),
        transport: hasLinkedVerificationRole(storedVerification)
          ? "composedDocuments"
          : "directEntry",
        fields: admission
          ? [...allowedFields.filter((field) => !field.startsWith("ticket")), "ordinaryAdmission"]
          : allowedFields,
        effects: [
          "publication",
          "manualReview",
          ...(has("startDate", "endDate") ? ["dateMovedNotification"] : []),
          ...(has("headliners", "lineup") ? ["provider"] : []),
          ...(has("headliners", "lineup", "ticketStatus") ? ["otherNotifications"] : []),
        ],
      },
    }),
  );
  const authority = {
    profile: "candidate" as const,
    allowedFields,
    evidenceAuthority: { storedVerification },
  };
  const baseline = await readRecipeCatalogueContext(
    database,
    editionId,
    programCatalogueVersion(authority),
  );
  await step("selectionRefused", () =>
    changeRecipeActivation(database, {
      sourceId,
      actorId,
      expectedGeneration: 0,
      reason,
      target: {
        revision,
        captures: sealed.captures,
        programEvidence: {
          version: 1,
          ...authority,
          registrationAuditId,
          authorityAuditId,
          acquisition,
          expiresAt,
          programSha256,
          manifestSha256: sealed.sha256,
          baselineSha256: jsonDigest(baseline),
          outputSha256,
        },
      },
    }),
  );
}

/** Record the finished operation once and report what the importer does with the festival now. */
function readResult(
  database: Database,
  { festival, reason, access }: Command,
  { sourceId, editionId, actorId }: { sourceId: string; editionId: string; actorId: string },
) {
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, FestivalSource } = tx.orm.public;
      const source = await FestivalSource.where({ id: sourceId })
        .select("nextRunAt", "lastAttemptAt", "lastError", "reviewPinId")
        .include("edition", (row) => row.select("recordState"))
        .include("recipeActivation", (row) => row.select("revision", "generation"))
        .firstOrThrow();
      const { recipeActivation, edition, reviewPinId, ...schedule } = source;
      const where = { action: onboardingAction, resourceKey: sourceId };
      const previous = await AdminAuditEntry.where(where).select("id").first();
      const audit =
        previous ??
        (await AdminAuditEntry.select("id").create({
          ...where,
          actorId,
          actorLabel: access ?? "administrator",
          afterValue: { editionId, ...recipeActivation },
          metadata: { festivalSlug: festival.slug, reason },
        }));
      return {
        status: previous ? ("unchanged" as const) : ("completed" as const),
        visibility: edition?.recordState === "TRACKING" ? ("hidden" as const) : ("public" as const),
        festivalSlug: festival.slug,
        editionId,
        sourceId,
        ...recipeActivation,
        ...schedule,
        reviewPending: reviewPinId !== null,
        auditId: audit.id,
      };
    },
    { isolationLevel: "Serializable" },
  );
}

/**
 * Take a new festival from its official address to an active source with a verified recipe. Every step is
 * one of the existing administrator operations and commits on its own, so a repeated call continues after
 * the last one. The festival stays hidden until the importer publishes its first observation.
 */
export async function onboardFestival(
  database: Database,
  command: Command,
  actorId: string,
  requestForBinding = createNativeRecipeRequest,
) {
  const { festival, source, reason } = command;
  try {
    const recipe = readRecipe(command);
    const { editionId: existing, ...found } = await readProgress(database, command, actorId);
    const { FestivalSource } = database.orm.public;
    const registered = await FestivalSource.where({ festivalSlug: festival.slug, url: source.url })
      .select("id")
      .include("recipeActivation", (row) => row.select("revision"))
      .first();
    if (existing && registered?.recipeActivation) {
      if (registered.recipeActivation.revision === null)
        refuse("selectionRefused", "An administrator stopped the checks of this source");
      return await readResult(database, command, {
        sourceId: registered.id,
        editionId: existing,
        actorId,
      });
    }
    // A second page would add another publishing source or restart the checks that an administrator stopped.
    const selected =
      existing &&
      (await FestivalSource.where({ editionId: existing })
        .where((row) => row.url.neq(source.url))
        .where((row) => row.recipeActivation.some())
        .select("url")
        .first());
    if (selected) refuse("sourceConflict", selected.url);
    const observed = await observe(database, command, recipe, requestForBinding);
    const editionId = existing ?? (await createFestival(database, command, actorId, found));
    const { sourceId } = await step("sourceConflict", () =>
      registerRecipeSource(
        database,
        { operation: "registerSource", festivalSlug: festival.slug, editionId, ...source, reason },
        actorId,
      ),
    );
    const scope = { sourceId, editionId, actorId };
    await selectRecipe(database, command, recipe, scope, observed);
    return await readResult(database, command, scope);
  } catch (error) {
    if (error instanceof OnboardingRefusal)
      return {
        status: "refused" as const,
        reason: error.reason,
        ...(error.message && { detail: error.message }),
      };
    if (isPrismaSerializationConflict(error) || isDuplicate(error))
      return { status: "refused" as const, reason: "concurrentChange" };
    throw error;
  }
}

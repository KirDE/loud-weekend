import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { importedEditionWhere } from "../../catalog/new-edition.ts";
import { fingerprint } from "../agent-contract.ts";
import {
  currentEditionFactEvidence,
  isEditionFactDecision,
  matchesEditionFactDecision,
} from "../edition-facts.ts";
import {
  recipeEventPrefix,
  queueImportEvent,
  type ImportEventReason,
} from "../import-event-queue.ts";
import {
  hasStoredVerificationChild,
  reviewsPageSequenceRoster,
} from "../recipe-program/stored-verification.ts";
import { readActiveStoredRecipe } from "./active-recipe.ts";
import { readAdmissionEventHold } from "./admission-event-hold.ts";
import { readArchiveEventHold } from "./archive-event-hold.ts";
import {
  archiveEpisodeEventId,
  archiveReviewEvidence,
  readArchiveReviewEpisode,
} from "./archive-review-episode.ts";
import { programBodyCount, RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "./catalogue-context.ts";
import { isArchiveWatchSource, RecipeNotApplicableError } from "./drafts.ts";
import { validNativeProgramCount } from "./program-captures.ts";
import { readProgramDiagnosticAcknowledgement } from "./program-candidate-acknowledgement.ts";
import { programDiagnosticEpisodeIsOpen } from "./program-candidate-receipt.ts";
import { programRepairFailureIsCurrent } from "./program-repair-event.ts";
import { readSealedProgramDateObservation } from "./program-review-preview.ts";
import { programCatalogueVersion, programPairSha256 } from "./program-selection.ts";
import { projectDateReview } from "./review-date-plan.ts";
import { matchesRecipeStagingAudit } from "./review-receipt.ts";
import { readSealedLineupBinding } from "./sealed-lineup-binding.ts";
import {
  programAcquisitionMatches,
  readSealedRecipeManifest,
  readSealedRecipePair,
} from "./sealed-replay.ts";
import { scopedLineupProfile, type ImporterRecipe } from "./schema.ts";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const identifiers = {
  kind: z.literal("recipe"),
  sourceId: id,
  attemptId: z.uuidv4(),
};
const review = z.object({
  ...identifiers,
  notice: z.literal("review"),
  candidateId: id,
});
const failure = z.object({
  ...identifiers,
  notice: z.enum(["fetch_error", "parser_error", "recipeEditionDatesMismatch"]),
});
const lineupProfile = z.literal("lineup");
const reviewDispatch = review.extend({ profile: z.enum(["lineup", "archive"]).optional() });
const failureDispatch = failure.extend({ profile: lineupProfile.optional() });
const admissionDispatch = review.extend({
  profile: z.literal("admission"),
  editionId: id,
  captureId: z.uuidv4(),
  generation: z.int().positive(),
  manifestSha256: digest,
});
const dateDispatch = admissionDispatch.extend({ profile: z.literal("dates") });
export const candidateWarningDecision = z.enum([
  "warningHold",
  "admissionWarningHold",
  "completeCandidateHold",
]);
const candidateDispatch = admissionDispatch.extend({
  profile: z.literal("candidate"),
  decision: z
    .union([
      candidateWarningDecision,
      z.enum(["rosterAdditions", "pageRosterAdditions", "camping", "editionFacts"]),
    ])
    .optional(),
});
const programRepairDispatch = failure.extend({
  profile: z.literal("program-repair"),
  notice: z.literal("parser_error"),
  failureAuditId: id,
});
const completion = { completedAt: z.iso.datetime() };
const admissionOutbox = admissionDispatch.extend(completion);
const dateOutbox = dateDispatch.extend(completion);
const candidateOutbox = candidateDispatch.extend(completion);
const programRepairOutbox = programRepairDispatch.extend(completion);
const outbox = z.union([
  reviewDispatch.extend(completion),
  failureDispatch.extend(completion),
  admissionOutbox,
  dateOutbox,
  candidateOutbox,
  programRepairOutbox,
]);
const retiredNotice = z.object({ kind: z.enum(["source", "repair"]) });

export type RecipeImportEvent = z.infer<typeof outbox>;
export type RecipeDispatchEvent = (
  | z.infer<typeof reviewDispatch>
  | z.infer<typeof failureDispatch>
  | z.infer<typeof admissionDispatch>
  | z.infer<typeof dateDispatch>
  | z.infer<typeof candidateDispatch>
  | z.infer<typeof programRepairDispatch>
) & {
  eventId: string;
};
/** An event is ready, waits for a lease or is settled for one reason. */
type PreparedImportEvent =
  | { event: RecipeDispatchEvent; defer?: undefined; reason?: undefined }
  | { defer: Date; event?: undefined; reason?: undefined }
  | { reason: ImportEventReason; event?: undefined; defer?: undefined };
export const organizerReviewEvent = z.strictObject({
  ...review.shape,
  eventId: digest,
});
export const lineupReviewEvent = organizerReviewEvent.extend({ profile: lineupProfile });
export const admissionReviewEvent = z.strictObject({ ...admissionDispatch.shape, eventId: digest });
export const dateReviewEvent = z.strictObject({ ...dateDispatch.shape, eventId: digest });
export const programCandidateReviewEvent = z.strictObject({
  ...candidateDispatch.shape,
  eventId: digest,
});
export const programRepairEvent = z.strictObject({
  ...programRepairDispatch.shape,
  eventId: digest,
});
export type OrganizerReviewEvent = z.infer<typeof organizerReviewEvent>;
export type LineupReviewEvent = z.infer<typeof lineupReviewEvent>;
export type AdmissionReviewEvent = z.infer<typeof admissionReviewEvent>;
export type DateReviewEvent = z.infer<typeof dateReviewEvent>;
export type ProgramCandidateReviewEvent = z.infer<typeof programCandidateReviewEvent>;
export type ProgramRepairEvent = z.infer<typeof programRepairEvent>;

/** Capabilities come from the immutable operational recipe, even when acquisition fails. */
export function recipeImportEventProfile(recipe: ImporterRecipe) {
  const [step] = recipe.steps;
  if (scopedLineupProfile(step)?.reviewPolicy === "additive") return "lineup" as const;
  return step.organizerInterval ? ("organizer" as const) : null;
}

const eventIdentity = (attemptId: string) => "recipe-" + attemptId;
const outboxKey = (attemptId: string, route?: Parameters<typeof recipeEventPrefix>[0]) =>
  recipeEventPrefix(route) + eventIdentity(attemptId);
const dispatchIdentity = (
  { kind, sourceId, notice, profile }: RecipeImportEvent,
  generation: number,
  episode: string | Date,
) => fingerprint({ kind, sourceId, generation, notice, episode, ...(profile && { profile }) });
const exactDispatchIdentity = (
  row: z.infer<
    typeof admissionOutbox | typeof dateOutbox | typeof candidateOutbox | typeof programRepairOutbox
  >,
) => fingerprint({ version: 1, ...row });

export function queueRecipeImportEvent(
  tx: Prisma.TransactionClient,
  event:
    | Omit<z.infer<typeof reviewDispatch>, "kind">
    | Omit<z.infer<typeof failureDispatch>, "kind">
    | Omit<z.infer<typeof admissionDispatch>, "kind">
    | Omit<z.infer<typeof dateDispatch>, "kind">
    | Omit<z.infer<typeof candidateDispatch>, "kind">
    | Omit<z.infer<typeof programRepairDispatch>, "kind">,
  completedAt: Date,
) {
  return queueImportEvent(
    tx,
    eventIdentity(event.attemptId),
    { ...event, kind: "recipe", completedAt: completedAt.toISOString() },
    completedAt,
  );
}

export async function readRecipeImportEvent(db: Prisma.TransactionClient, attemptId: string) {
  const rows = await db.operationalState.findMany({
    where: {
      key: {
        in: [
          outboxKey(attemptId),
          outboxKey(attemptId, { profile: "dates" }),
          outboxKey(attemptId, { profile: "candidate" }),
          outboxKey(attemptId, { profile: "candidate", decision: "camping" }),
          outboxKey(attemptId, { profile: "candidate", decision: "warningHold" }),
          outboxKey(attemptId, { profile: "candidate", decision: "admissionWarningHold" }),
          outboxKey(attemptId, { profile: "candidate", decision: "rosterAdditions" }),
          outboxKey(attemptId, { profile: "candidate", decision: "pageRosterAdditions" }),
        ],
      },
    },
    select: { key: true, payload: true },
  });
  const events = rows.map((row) => {
    const parsed = outbox.safeParse(row.payload);
    return parsed.success &&
      parsed.data.attemptId === attemptId &&
      row.key === outboxKey(attemptId, parsed.data)
      ? parsed.data
      : null;
  });
  if (events.length === 1) return events[0];
  if (events.length !== 2) return null;
  // Recovery retains the original hold outbox for its durable audit receipt.
  const roster = events.find(
    (event) => event?.profile === "candidate" && event.decision === "pageRosterAdditions",
  );
  const hold = events.find(
    (event) => event?.profile === "candidate" && event.decision === "completeCandidateHold",
  );
  return roster &&
    hold &&
    fingerprint({ ...hold, decision: "pageRosterAdditions" }) === fingerprint(roster)
    ? roster
    : null;
}

async function readRecipeReviewEvent(
  tx: Prisma.TransactionClient,
  event: OrganizerReviewEvent | LineupReviewEvent,
  generation: number,
) {
  const row = await tx.operationalState.findUnique({ where: { key: outboxKey(event.attemptId) } });
  const envelope = z.object({ status: z.enum(["pending", "done"]) }).safeParse(row?.payload);
  const parsed = outbox.safeParse(row?.payload);
  if (!envelope.success || !parsed.success) return null;
  const { data } = parsed;
  return data.notice === "review" &&
    data.profile === ("profile" in event ? event.profile : undefined) &&
    data.sourceId === event.sourceId &&
    data.attemptId === event.attemptId &&
    data.candidateId === event.candidateId &&
    dispatchIdentity(data, generation, data.candidateId) === event.eventId
    ? data
    : null;
}

export async function readOrganizerReviewEvent(
  tx: Prisma.TransactionClient,
  event: OrganizerReviewEvent,
  generation: number,
) {
  const parsed = organizerReviewEvent.safeParse(event);
  return parsed.success ? readRecipeReviewEvent(tx, parsed.data, generation) : null;
}

export async function readLineupReviewEvent(
  tx: Prisma.TransactionClient,
  event: LineupReviewEvent,
  generation: number,
) {
  const parsed = lineupReviewEvent.safeParse(event);
  return parsed.success ? readRecipeReviewEvent(tx, parsed.data, generation) : null;
}

export async function readAdmissionReviewEvent(
  tx: Prisma.TransactionClient,
  event: AdmissionReviewEvent,
) {
  const parsed = admissionReviewEvent.safeParse(event);
  if (!parsed.success) return null;
  const row = await tx.operationalState.findUnique({ where: { key: outboxKey(event.attemptId) } });
  const envelope = admissionOutbox
    .extend({ status: z.enum(["pending", "done"]) })
    .safeParse(row?.payload);
  if (!envelope.success) return null;
  const { status: _status, completedAt, ...dispatch } = envelope.data;
  const eventId = exactDispatchIdentity({ ...dispatch, completedAt });
  return fingerprint({ ...dispatch, eventId }) === fingerprint(parsed.data) ? completedAt : null;
}

export async function readProgramRepairEvent(
  tx: Prisma.TransactionClient,
  event: ProgramRepairEvent,
) {
  const parsed = programRepairEvent.safeParse(event);
  if (!parsed.success) return null;
  const row = await tx.operationalState.findUnique({ where: { key: outboxKey(event.attemptId) } });
  const stored = programRepairOutbox
    .extend({ status: z.enum(["pending", "done"]) })
    .safeParse(row?.payload);
  if (!stored.success) return null;
  const { status: _status, completedAt, ...dispatch } = stored.data;
  const eventId = exactDispatchIdentity({ ...dispatch, completedAt });
  return fingerprint({ ...dispatch, eventId }) === fingerprint(parsed.data) ? completedAt : null;
}

export async function readDateReviewEvent(tx: Prisma.TransactionClient, event: DateReviewEvent) {
  return readProgramReviewEvent(tx, event);
}

export async function readProgramCandidateEvent(
  tx: Prisma.TransactionClient,
  event: ProgramCandidateReviewEvent,
) {
  return readProgramReviewEvent(tx, event);
}

async function readProgramReviewEvent(
  tx: Prisma.TransactionClient,
  event: DateReviewEvent | ProgramCandidateReviewEvent,
) {
  const review = event.profile === "dates" ? dateReviewEvent : programCandidateReviewEvent;
  const parsed = review.safeParse(event);
  if (!parsed.success) return null;
  const row = await tx.operationalState.findUnique({
    where: { key: outboxKey(event.attemptId, event) },
  });
  const schema = event.profile === "dates" ? dateOutbox : candidateOutbox;
  const stored = schema.extend({ status: z.enum(["pending", "done"]) }).safeParse(row?.payload);
  if (!stored.success) return null;
  const { status: _status, completedAt, ...dispatch } = stored.data;
  const eventId = exactDispatchIdentity({ ...dispatch, completedAt });
  return fingerprint({ ...dispatch, eventId }) === fingerprint(parsed.data) ? completedAt : null;
}

async function hasScopedReviewCapture(
  tx: Prisma.TransactionClient,
  input: {
    candidateId: string;
    attemptId: string;
    sourceUrl: string;
    completedAt: string;
    selection: NonNullable<Awaited<ReturnType<typeof readActiveStoredRecipe>>>;
    admission?: Omit<AdmissionReviewEvent, "eventId">;
    archiveEpisode?: NonNullable<Awaited<ReturnType<typeof readArchiveReviewEpisode>>>;
    capture: {
      id: string;
      recordedAt: Date;
      expiresAt: Date;
      manifestSha256: string;
      manifest: Prisma.JsonValue;
    } | null;
  },
) {
  const {
    candidateId,
    attemptId,
    sourceUrl,
    completedAt,
    selection,
    capture,
    admission,
    archiveEpisode,
  } = input;
  const completed = new Date(completedAt);
  if (!capture || capture.recordedAt > completed || capture.expiresAt <= completed) return false;
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  if (
    !manifest ||
    manifest.expiresAt !== capture.expiresAt.toISOString() ||
    manifest.documents[0]?.format !== "html" ||
    manifest.documents[0]?.url !== sourceUrl
  )
    return false;
  const stage = {
    captureId: capture.id,
    manifestSha256: capture.manifestSha256,
    attemptPinId: attemptId,
  };
  if (selection.kind === "program") {
    if (manifest.version !== 3 || manifest.documents.length !== 1 || admission || archiveEpisode)
      return false;
    return (
      Boolean(
        await readSealedLineupBinding(
          tx,
          selection.sourceId,
          selection,
          selection.generation,
          manifest,
        ),
      ) &&
      (await tx.importerRecipeCaptureBody.count({ where: { runId: capture.id } })) ===
        manifest.documents.length + 1 &&
      matchesRecipeStagingAudit(tx, candidateId, stage)
    );
  }
  if (
    manifest.version !== 2 ||
    !readSealedRecipePair(selection.binding, selection.recipe, manifest.pairSha256)
  )
    return false;
  if (admission) {
    const { linkedAdmission: evidence, documents } = manifest;
    if (
      capture.id !== admission.captureId ||
      capture.manifestSha256 !== admission.manifestSha256 ||
      !evidence?.homepage ||
      evidence.homepage.documentSha256 !== documents[0].sha256 ||
      !evidence.link ||
      evidence.link.parentDocumentSha256 !== documents[0].sha256 ||
      (evidence.link.outcome === "approved"
        ? documents.length !== 2 ||
          documents[1].url !== evidence.link.targetUrl ||
          documents[1].format !== "html" ||
          documents[1].sha256 !== evidence.child?.documentSha256
        : evidence.link.outcome !== "absent" || documents.length !== 1 || evidence.child)
    )
      return false;
    if (
      (await tx.importerRecipeCaptureBody.count({ where: { runId: capture.id } })) !==
      documents.length
    )
      return false;
  } else if (manifest.documents.length !== 1) return false;
  if (
    archiveEpisode &&
    (archiveEpisode.captureId !== capture.id ||
      archiveEpisode.manifestSha256 !== capture.manifestSha256 ||
      archiveReviewEvidence(manifest, sourceUrl) !== archiveEpisode.evidenceSha256 ||
      (await tx.importerRecipeCaptureBody.count({ where: { runId: capture.id } })) !== 1)
  )
    return false;
  return matchesRecipeStagingAudit(tx, candidateId, stage);
}

export async function prepareRecipeImportEvent(
  db: PrismaClient,
  value: RecipeImportEvent,
  now = new Date(),
  expected: { outboxKey?: string; dispatchId?: string } = {},
): Promise<PreparedImportEvent> {
  const parsed = outbox.safeParse(value);
  if (!parsed.success) {
    if (retiredNotice.safeParse(value).success) return { reason: "retired" };
    // After a rollback this can be an event of the newer release. Only that release can judge it.
    throw new Error("Unreadable import event");
  }
  const { completedAt, ...dispatch } = parsed.data;
  const { sourceId, attemptId, notice, profile } = dispatch;
  if (expected.outboxKey && expected.outboxKey !== outboxKey(attemptId, dispatch))
    return { reason: "contract_mismatch" };
  return db.$transaction(
    async (tx) => {
      const pin = await tx.recipeAttemptPin.findUnique({ where: { id: attemptId, sourceId } });
      if (!pin || pin.claimedAt > new Date(completedAt)) return { reason: "attempt_missing" };
      const source = await tx.festivalSource.findUnique({
        where: {
          id: sourceId,
          enabled: true,
          configurationBackfilledAt: { not: null },
          edition: importedEditionWhere,
        },
      });
      if (!source) return { reason: "source_changed" };
      if (source.lastAttemptAt?.toISOString() !== completedAt) return { reason: "superseded" };

      // Protected review repeats its own sealed replay and authorization before
      // any decision can be applied. This read only determines wake-up readiness.
      const selection = await readActiveStoredRecipe(tx, sourceId, "preview").catch(
        (error: unknown) => {
          if (error instanceof RecipeNotApplicableError) return null;
          throw error;
        },
      );
      if (selection?.revision !== pin.revision || selection.generation !== pin.generation)
        return { reason: "recipe_changed" };
      if (dispatch.profile === "program-repair") {
        if (selection.kind !== "program") return { reason: "contract_mismatch" };
        const eventId = exactDispatchIdentity({ ...dispatch, completedAt });
        if (expected.dispatchId && expected.dispatchId !== eventId) return { reason: "superseded" };
        const event = { ...dispatch, eventId };
        if ((await readProgramRepairEvent(tx, event)) !== completedAt)
          return { reason: "contract_mismatch" };
        // A new claim or an edit of the source does not mean that the failure is over.
        if (source.updatedAt.toISOString() !== completedAt) return { reason: "source_changed" };
        return (await programRepairFailureIsCurrent(
          tx,
          selection,
          { ...dispatch, completedAt },
          now,
        ))
          ? { event }
          : { reason: "failure_closed" };
      }
      // Any selected recipe can lose its pages. Only typed reviews depend on its capabilities.
      const collectionFailure =
        profile === undefined && (notice === "fetch_error" || notice === "parser_error");
      if (
        !collectionFailure &&
        (selection.kind === "program"
          ? dispatch.profile === "dates" || dispatch.profile === "candidate"
            ? (dispatch.profile === "candidate"
                ? !("profile" in selection.programAuthority) ||
                  !matchesEditionFactDecision(
                    selection.programAuthority.evidenceAuthority,
                    dispatch.decision,
                  ) ||
                  (dispatch.decision === "completeCandidateHold" &&
                    !selection.programAuthority.evidenceAuthority.storedVerification
                      ?.completeCandidate) ||
                  (dispatch.decision === "pageRosterAdditions" &&
                    !reviewsPageSequenceRoster(
                      selection.programAuthority.evidenceAuthority.storedVerification,
                    )) ||
                  (dispatch.decision === "rosterAdditions" &&
                    !selection.programAuthority.evidenceAuthority.storedVerification
                      ?.reviewRosterAdditions &&
                    !selection.programAuthority.evidenceAuthority.storedVerification
                      ?.partialAnnouncement)
                : "profile" in selection.programAuthority ||
                  selection.programAuthority.allowedFields[0] !== "startDate") ||
              dispatch.editionId !== selection.editionId ||
              dispatch.generation !== pin.generation
            : profile !== "lineup" || !["review", "recipeEditionDatesMismatch"].includes(notice)
          : profile === "admission"
            ? !selection.recipe.linkedAdmission ||
              dispatch.editionId !== selection.editionId ||
              dispatch.generation !== pin.generation
            : profile === "archive"
              ? !selection.recipe.steps[0].archiveWatch
              : recipeImportEventProfile(selection.recipe) !== (profile ?? "organizer"))
      )
        return { reason: "contract_mismatch" };
      if (profile === "archive" && !isArchiveWatchSource(source))
        return { reason: "source_changed" };
      const archiveEpisode =
        profile === "archive" ? await readArchiveReviewEpisode(tx, sourceId) : null;
      if (
        dispatch.profile === "archive" &&
        (!archiveEpisode ||
          archiveEpisode.editionId !== selection.editionId ||
          archiveEpisode.revision !== pin.revision ||
          archiveEpisode.generation !== pin.generation ||
          archiveEpisode.attemptPinId !== attemptId ||
          archiveEpisode.candidateId !== dispatch.candidateId)
      )
        return { reason: "superseded" };
      const error = notice === "recipeEditionDatesMismatch" ? "parser_error" : notice;
      const episode = notice === "review" ? dispatch.candidateId : source.failureStartedAt;
      if (
        !episode ||
        (notice !== "review" && (source.lastError !== error || source.consecutiveFailures === 0))
      )
        return { reason: "failure_closed" };
      const eventId = archiveEpisode
        ? archiveEpisodeEventId(archiveEpisode)
        : parsed.data.profile === "admission" ||
            parsed.data.profile === "dates" ||
            parsed.data.profile === "candidate"
          ? exactDispatchIdentity(parsed.data)
          : dispatchIdentity(parsed.data, pin.generation, episode);
      if (expected.dispatchId && expected.dispatchId !== eventId) return { reason: "superseded" };

      if (notice === "review") {
        if (source.reviewPinId !== attemptId) return { reason: "superseded" };
        const candidate = await tx.ingestionCandidate.findUnique({
          where: {
            id: dispatch.candidateId,
            festivalSlug: source.festivalSlug,
            sourceYear: source.editionYear,
            reviewState: "PENDING",
            publishable: false,
            publishedAt: null,
            reviewedAt: null,
            reviewActor: null,
            attempt: {
              status: "REVIEW",
              festivalSlug: source.festivalSlug,
              requestedUrl: source.url,
              recipeCapture: {
                ...((profile === "lineup" ||
                  profile === "admission" ||
                  profile === "archive" ||
                  profile === "dates" ||
                  profile === "candidate") && {
                  sourceId,
                  revision: pin.revision,
                }),
                pinId: attemptId,
                recordedBy: RECIPE_WORKER_LABEL,
                expiresAt: { gt: now },
              },
            },
          },
          select: {
            id: true,
            attempt: {
              select: {
                recipeCapture: {
                  select: {
                    id: true,
                    recordedAt: true,
                    expiresAt: true,
                    manifestSha256: true,
                    manifest: true,
                  },
                },
              },
            },
          },
        });
        const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, selection.editionId);
        const baselineVersion =
          selection.kind === "program"
            ? programCatalogueVersion(selection.programAuthority)
            : profile === "admission"
              ? 4
              : 3;
        if (!candidate) return { reason: "review_closed" };
        if (baseline?.version !== baselineVersion) return { reason: "contract_mismatch" };
        if (
          profile !== "archive" &&
          !catalogueContextMatches(
            await readRecipeCatalogueContext(tx, selection.editionId, baselineVersion),
            baseline,
          )
        )
          return { reason: "catalogue_changed" };
        if (dispatch.profile === "dates" || dispatch.profile === "candidate") {
          const capture = candidate.attempt.recipeCapture;
          if (
            selection.kind !== "program" ||
            (dispatch.profile === "dates" && baseline.version !== 4) ||
            !capture ||
            capture.id !== dispatch.captureId ||
            capture.manifestSha256 !== dispatch.manifestSha256 ||
            capture.recordedAt > new Date(completedAt) ||
            source.lastSuccessAt?.toISOString() !== completedAt
          )
            return { reason: "evidence_mismatch" };
          const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
          if (
            manifest?.version !== 3 ||
            manifest.programSha256 !== selection.programSha256 ||
            !(dispatch.profile === "candidate"
              ? validNativeProgramCount(selection.binding, manifest.documents.length)
              : manifest.documents.length === 1) ||
            manifest.pairSha256 !== programPairSha256(selection) ||
            manifest.expiresAt !== capture.expiresAt.toISOString() ||
            manifest.documents[0].url !== source.url ||
            manifest.documents[0].format !== "html" ||
            !programAcquisitionMatches(
              selection.binding,
              manifest.documents,
              manifest.linkedHtml,
              manifest.pageSequence,
            ) ||
            manifest.documents.some(({ observedAt }) => observedAt > completedAt) ||
            (await tx.importerRecipeCaptureBody.count({ where: { runId: capture.id } })) !==
              programBodyCount(manifest) ||
            !(await matchesRecipeStagingAudit(tx, candidate.id, {
              captureId: capture.id,
              manifestSha256: capture.manifestSha256,
              attemptPinId: attemptId,
            })) ||
            (await readProgramReviewEvent(tx, { ...dispatch, eventId })) !== completedAt
          )
            return { reason: "evidence_mismatch" };
          if (dispatch.profile === "dates") {
            const observation = readSealedProgramDateObservation(manifest);
            if (!observation || baseline.version !== 4) return { reason: "evidence_mismatch" };
            const plan = projectDateReview(observation, source.url, baseline);
            if (plan.status !== "planned" || plan.changes.length === 0)
              return { reason: "evidence_mismatch" };
          } else {
            const admissionHold = dispatch.decision === "admissionWarningHold";
            if (
              manifest.programResult?.outcome.status !== "candidate" ||
              (isEditionFactDecision(dispatch.decision) &&
                !currentEditionFactEvidence(manifest.documents[0].observedAt, now)) ||
              manifest.programResult.outcome.diagnostic !== (dispatch.decision === "warningHold") ||
              (admissionHold &&
                (!("profile" in selection.programAuthority) ||
                  !hasStoredVerificationChild(
                    selection.programAuthority.evidenceAuthority.storedVerification,
                  )))
            )
              return { reason: "evidence_mismatch" };
            if (candidateWarningDecision.safeParse(dispatch.decision).success) {
              const diagnostic = await readProgramDiagnosticAcknowledgement(
                tx,
                { ...dispatch, eventId },
                baseline.year,
                completedAt,
              );
              if (!diagnostic) return { reason: "evidence_mismatch" };
              if (!(await programDiagnosticEpisodeIsOpen(tx, diagnostic.episodeSha256)))
                return { reason: "review_closed" };
            }
          }
        }
        if (
          (profile === "lineup" || profile === "admission" || profile === "archive") &&
          !(await hasScopedReviewCapture(tx, {
            candidateId: candidate.id,
            attemptId,
            sourceUrl: source.url,
            completedAt,
            selection,
            capture: candidate.attempt.recipeCapture,
            ...(dispatch.profile === "admission" && { admission: dispatch }),
            ...(archiveEpisode && { archiveEpisode }),
          }))
        )
          return { reason: "evidence_mismatch" };
        if (
          dispatch.profile === "admission" &&
          (await readAdmissionEventHold(tx, { ...dispatch, eventId }, completedAt)).status !==
            "missing"
        )
          return { reason: "review_closed" };
        if (
          archiveEpisode &&
          (await readArchiveEventHold(tx, { sourceId, eventId })).status === "recorded"
        )
          return { reason: "review_closed" };
      } else {
        if (source.reviewPinId !== null) return { reason: "superseded" };
        // A date mismatch is bound to the compared interval. Other typed
        // failures are tied to the acknowledged source attempt and health.
        if (notice === "recipeEditionDatesMismatch") {
          const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, selection.editionId);
          const edition = await tx.festivalEdition.findUnique({
            where: { id: selection.editionId, recordState: "CURRENT" },
            select: { startDate: true, endDate: true },
          });
          if (baseline?.version !== 3) return { reason: "contract_mismatch" };
          if (
            !edition ||
            (edition.startDate?.toISOString().slice(0, 10) ?? null) !== baseline.startDate ||
            (edition.endDate?.toISOString().slice(0, 10) ?? null) !== baseline.endDate
          )
            return { reason: "catalogue_changed" };
        }
      }
      if (source.leaseExpiresAt && source.leaseExpiresAt > now)
        return { defer: source.leaseExpiresAt };
      if (
        source.leaseOwner ||
        source.leaseExpiresAt ||
        source.updatedAt.toISOString() !== completedAt
      )
        return { reason: "source_changed" };
      return { event: { ...dispatch, eventId } };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: PROGRAM_TRANSACTION_MS,
    },
  );
}

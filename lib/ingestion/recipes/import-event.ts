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
import { programBodyCount, RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "./catalogue-context.ts";
import { RecipeNotApplicableError } from "./drafts.ts";
import { validNativeProgramCount } from "./program-captures.ts";
import { readProgramDiagnosticAcknowledgement } from "./program-candidate-acknowledgement.ts";
import { programDiagnosticEpisodeIsOpen } from "./program-candidate-receipt.ts";
import { programRepairFailureIsCurrent } from "./program-repair-event.ts";
import { readSealedProgramDateObservation } from "./program-review-preview.ts";
import { programCatalogueVersion, programPairSha256 } from "./program-selection.ts";
import { projectDateReview } from "./review-date-plan.ts";
import { matchesRecipeStagingAudit } from "./review-receipt.ts";
import { readSealedLineupBinding } from "./sealed-lineup-binding.ts";
import { programAcquisitionMatches, readSealedRecipeManifest } from "./sealed-replay.ts";
import { within } from "../../transaction-bridge.ts";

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
const lineupDispatch = review.extend({ profile: z.literal("lineup") });
const failureDispatch = z.object({
  ...identifiers,
  notice: z.enum(["fetch_error", "parser_error"]),
  profile: z.undefined().optional(),
});
/** The page shows other dates than the edition that its line-up belongs to. */
const dateMismatchDispatch = z.object({
  ...identifiers,
  notice: z.literal("recipeEditionDatesMismatch"),
  profile: z.literal("lineup"),
});
const dateDispatch = review.extend({
  profile: z.literal("dates"),
  editionId: id,
  captureId: z.uuidv4(),
  generation: z.int().positive(),
  manifestSha256: digest,
});
export const candidateWarningDecision = z.enum([
  "warningHold",
  "admissionWarningHold",
  "completeCandidateHold",
]);
const candidateDispatch = dateDispatch.extend({
  profile: z.literal("candidate"),
  decision: z
    .union([
      candidateWarningDecision,
      z.enum(["rosterAdditions", "pageRosterAdditions", "camping", "editionFacts"]),
    ])
    .optional(),
});
const programRepairDispatch = z.object({
  ...identifiers,
  profile: z.literal("program-repair"),
  notice: z.literal("parser_error"),
  failureAuditId: id,
});
const completion = { completedAt: z.iso.datetime() };
const dateOutbox = dateDispatch.extend(completion);
const candidateOutbox = candidateDispatch.extend(completion);
const programRepairOutbox = programRepairDispatch.extend(completion);
const outbox = z.union([
  lineupDispatch.extend(completion),
  failureDispatch.extend(completion),
  dateMismatchDispatch.extend(completion),
  dateOutbox,
  candidateOutbox,
  programRepairOutbox,
]);
const retiredNotice = z.object({ kind: z.enum(["source", "repair"]) });

export type RecipeImportEvent = z.infer<typeof outbox>;
export type RecipeDispatchEvent = (
  | z.infer<typeof lineupDispatch>
  | z.infer<typeof failureDispatch>
  | z.infer<typeof dateMismatchDispatch>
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
export const lineupReviewEvent = z.strictObject({ ...lineupDispatch.shape, eventId: digest });
export const dateReviewEvent = z.strictObject({ ...dateDispatch.shape, eventId: digest });
export const programCandidateReviewEvent = z.strictObject({
  ...candidateDispatch.shape,
  eventId: digest,
});
export const programRepairEvent = z.strictObject({
  ...programRepairDispatch.shape,
  eventId: digest,
});
export type LineupReviewEvent = z.infer<typeof lineupReviewEvent>;
export type DateReviewEvent = z.infer<typeof dateReviewEvent>;
export type ProgramCandidateReviewEvent = z.infer<typeof programCandidateReviewEvent>;
export type ProgramRepairEvent = z.infer<typeof programRepairEvent>;

const eventIdentity = (attemptId: string) => "recipe-" + attemptId;
const outboxKey = (attemptId: string, route?: Parameters<typeof recipeEventPrefix>[0]) =>
  recipeEventPrefix(route) + eventIdentity(attemptId);
const dispatchIdentity = (
  { kind, sourceId, notice, profile }: RecipeImportEvent,
  generation: number,
  episode: string | Date,
) => fingerprint({ kind, sourceId, generation, notice, episode, ...(profile && { profile }) });
const exactDispatchIdentity = (
  row: z.infer<typeof dateOutbox | typeof candidateOutbox | typeof programRepairOutbox>,
) => fingerprint({ version: 1, ...row });

export async function queueRecipeImportEvent(
  tx: Prisma.TransactionClient,
  event:
    | Omit<z.infer<typeof lineupDispatch>, "kind">
    | Omit<z.infer<typeof failureDispatch>, "kind">
    | Omit<z.infer<typeof dateMismatchDispatch>, "kind">
    | Omit<z.infer<typeof dateDispatch>, "kind">
    | Omit<z.infer<typeof candidateDispatch>, "kind">
    | Omit<z.infer<typeof programRepairDispatch>, "kind">,
  completedAt: Date,
) {
  return queueImportEvent(
    await within(tx),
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

export async function readLineupReviewEvent(
  tx: Prisma.TransactionClient,
  value: LineupReviewEvent,
  generation: number,
) {
  const event = lineupReviewEvent.safeParse(value);
  if (!event.success) return null;
  const row = await tx.operationalState.findUnique({
    where: { key: outboxKey(event.data.attemptId) },
  });
  const stored = lineupDispatch
    .extend({ ...completion, status: z.enum(["pending", "done"]) })
    .safeParse(row?.payload);
  if (!stored.success) return null;
  const { status: _status, ...data } = stored.data;
  const { completedAt: _completedAt, ...dispatch } = data;
  const eventId = dispatchIdentity(data, generation, data.candidateId);
  return fingerprint({ ...dispatch, eventId }) === fingerprint(event.data) ? data : null;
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

async function hasLineupReviewCapture(
  tx: Prisma.TransactionClient,
  input: {
    candidateId: string;
    attemptId: string;
    sourceUrl: string;
    completedAt: string;
    selection: NonNullable<Awaited<ReturnType<typeof readActiveStoredRecipe>>>;
    capture: {
      id: string;
      recordedAt: Date;
      expiresAt: Date;
      manifestSha256: string;
      manifest: Prisma.JsonValue;
    } | null;
  },
) {
  const { candidateId, attemptId, sourceUrl, completedAt, selection, capture } = input;
  const completed = new Date(completedAt);
  if (!capture || capture.recordedAt > completed || capture.expiresAt <= completed) return false;
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  if (
    !manifest ||
    manifest.expiresAt !== capture.expiresAt.toISOString() ||
    manifest.documents.length !== 1 ||
    manifest.documents[0].format !== "html" ||
    manifest.documents[0].url !== sourceUrl
  )
    return false;
  const { sourceId, generation } = selection;
  return (
    !!(await readSealedLineupBinding(
      await within(tx),
      sourceId,
      selection,
      generation,
      manifest,
    )) &&
    (await tx.importerRecipeCaptureBody.count({ where: { runId: capture.id } })) ===
      programBodyCount(manifest) &&
    matchesRecipeStagingAudit(await within(tx), candidateId, {
      captureId: capture.id,
      manifestSha256: capture.manifestSha256,
      attemptPinId: attemptId,
    })
  );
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
  const { sourceId, attemptId, notice } = dispatch;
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
      const selection = await readActiveStoredRecipe(await within(tx), sourceId, "preview").catch(
        (error: unknown) => {
          if (error instanceof RecipeNotApplicableError) return null;
          throw error;
        },
      );
      if (selection?.revision !== pin.revision || selection.generation !== pin.generation)
        return { reason: "recipe_changed" };
      if (dispatch.profile === "program-repair") {
        const eventId = exactDispatchIdentity({ ...dispatch, completedAt });
        if (expected.dispatchId && expected.dispatchId !== eventId) return { reason: "superseded" };
        const event = { ...dispatch, eventId };
        if ((await readProgramRepairEvent(tx, event)) !== completedAt)
          return { reason: "contract_mismatch" };
        // A new claim or an edit of the source does not mean that the failure is over.
        if (source.updatedAt.toISOString() !== completedAt) return { reason: "source_changed" };
        return (await programRepairFailureIsCurrent(
          await within(tx),
          selection,
          { ...dispatch, completedAt },
          now,
        ))
          ? { event }
          : { reason: "failure_closed" };
      }
      // Any selected recipe can lose its pages. Only typed reviews depend on its capabilities.
      const { programAuthority: authority } = selection;
      const candidateAuthority = "profile" in authority ? authority.evidenceAuthority : null;
      const allowedField = "profile" in authority ? null : authority.allowedFields[0];
      if (dispatch.profile === "lineup" && allowedField !== "lineup")
        return { reason: "contract_mismatch" };
      if (
        (dispatch.profile === "dates" || dispatch.profile === "candidate") &&
        (dispatch.editionId !== selection.editionId || dispatch.generation !== pin.generation)
      )
        return { reason: "contract_mismatch" };
      if (dispatch.profile === "dates" && allowedField !== "startDate")
        return { reason: "contract_mismatch" };
      if (dispatch.profile === "candidate") {
        const { decision } = dispatch;
        const verification = candidateAuthority?.storedVerification;
        if (
          !candidateAuthority ||
          !matchesEditionFactDecision(candidateAuthority, decision) ||
          (decision === "completeCandidateHold" && !verification?.completeCandidate) ||
          (decision === "pageRosterAdditions" && !reviewsPageSequenceRoster(verification)) ||
          (decision === "rosterAdditions" &&
            !verification?.reviewRosterAdditions &&
            !verification?.partialAnnouncement)
        )
          return { reason: "contract_mismatch" };
      }
      const error = notice === "recipeEditionDatesMismatch" ? "parser_error" : notice;
      const episode = notice === "review" ? dispatch.candidateId : source.failureStartedAt;
      if (
        !episode ||
        (notice !== "review" && (source.lastError !== error || source.consecutiveFailures === 0))
      )
        return { reason: "failure_closed" };
      const eventId =
        parsed.data.profile === "dates" || parsed.data.profile === "candidate"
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
                sourceId,
                revision: pin.revision,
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
        const baselineVersion = programCatalogueVersion(authority);
        if (!candidate) return { reason: "review_closed" };
        if (baseline?.version !== baselineVersion) return { reason: "contract_mismatch" };
        if (
          !catalogueContextMatches(
            await readRecipeCatalogueContext(
              await within(tx),
              selection.editionId,
              baselineVersion,
            ),
            baseline,
          )
        )
          return { reason: "catalogue_changed" };
        if (dispatch.profile === "dates" || dispatch.profile === "candidate") {
          const capture = candidate.attempt.recipeCapture;
          if (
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
            !manifest ||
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
            !(await matchesRecipeStagingAudit(await within(tx), candidate.id, {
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
              (admissionHold && !hasStoredVerificationChild(candidateAuthority?.storedVerification))
            )
              return { reason: "evidence_mismatch" };
            if (candidateWarningDecision.safeParse(dispatch.decision).success) {
              const diagnostic = await readProgramDiagnosticAcknowledgement(
                await within(tx),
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
          dispatch.profile === "lineup" &&
          !(await hasLineupReviewCapture(tx, {
            candidateId: candidate.id,
            attemptId,
            sourceUrl: source.url,
            completedAt,
            selection,
            capture: candidate.attempt.recipeCapture,
          }))
        )
          return { reason: "evidence_mismatch" };
      } else {
        if (source.reviewPinId !== null) return { reason: "superseded" };
        // A date mismatch is bound to the compared interval. Any other failure is
        // tied to the acknowledged source attempt and health.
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

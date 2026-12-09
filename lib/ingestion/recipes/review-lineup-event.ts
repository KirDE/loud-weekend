import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { fingerprint } from "../agent-contract.ts";
import { captureTimestamp } from "./capture.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import { RecipeAdministratorRequiredError } from "./drafts.ts";
import { readLineupReviewEvent, type LineupReviewEvent } from "./import-event.ts";
import {
  lineupDecisionIntent,
  matchesRecipeStagingAudit,
  matchRecipeRejectionReceipt,
  readRecipeRejectionReceipt,
  readStagedRecipeDecisionCandidate,
  type readRecipeApproval,
} from "./review-receipt.ts";
import { MAX_FIELD_VALUES } from "./schema.ts";
import { readSealedRecipeManifest, readSealedRecipePair } from "./sealed-replay.ts";

export const lineupEventProofSha256 = z.string().regex(/^[0-9a-f]{64}$/u);

export function requireLineupEventOperator(actorId: string) {
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Lineup events require the operator");
}

/** Verify historical event lineage even after selection rollback or capture-body cleanup. */
export async function readLineupEventBinding(
  tx: Prisma.TransactionClient,
  event: LineupReviewEvent,
) {
  const candidate = await tx.ingestionCandidate.findUnique({
    where: {
      id: event.candidateId,
      attempt: {
        status: "REVIEW",
        recipeCapture: {
          sourceId: event.sourceId,
          pinId: event.attemptId,
          recordedBy: RECIPE_WORKER_LABEL,
        },
      },
    },
    select: {
      sourceYear: true,
      festivalSlug: true,
      runId: true,
      attempt: {
        select: {
          requestedUrl: true,
          festivalSlug: true,
          runId: true,
          recipeCapture: {
            select: {
              id: true,
              recordedAt: true,
              expiresAt: true,
              manifest: true,
              manifestSha256: true,
              draft: { select: { editionId: true, revision: true, binding: true, recipe: true } },
              pin: {
                select: {
                  revision: true,
                  generation: true,
                  claimedAt: true,
                  catalogueContext: true,
                },
              },
            },
          },
        },
      },
    },
  });
  const capture = candidate?.attempt.recipeCapture;
  if (
    !candidate ||
    !capture?.pin ||
    candidate.festivalSlug !== candidate.attempt.festivalSlug ||
    candidate.runId !== candidate.attempt.runId
  ) {
    return null;
  }
  const { pin, draft } = capture;
  const outbox = await readLineupReviewEvent(tx, event, pin.generation);
  if (!outbox) return null;
  const completedAt = new Date(outbox.completedAt);
  if (
    completedAt < capture.recordedAt ||
    completedAt < pin.claimedAt ||
    completedAt >= capture.expiresAt
  ) {
    return null;
  }
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  if (
    manifest?.version !== 2 ||
    manifest.documents.length !== 1 ||
    manifest.expiresAt !== capture.expiresAt.toISOString()
  ) {
    return null;
  }
  const pair = readSealedRecipePair(draft.binding, draft.recipe, manifest.pairSha256);
  const interval = pair?.recipe.steps[0].lineupCardInterval;
  if (!pair || interval?.reviewPolicy !== "additive" || draft.revision !== pin.revision)
    return null;
  const sourceUrl = pair.binding.origin + pair.binding.entryPath;
  const [document] = manifest.documents;
  const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, draft.editionId);
  if (
    !baseline ||
    baseline.version < 3 ||
    !baseline.startDate ||
    !baseline.endDate ||
    baseline.year !== candidate.sourceYear ||
    baseline.year !== pair.binding.editionYear ||
    sourceUrl !== candidate.attempt.requestedUrl ||
    document.url !== sourceUrl ||
    document.format !== "html"
  ) {
    return null;
  }
  return {
    decisionBinding: {
      editionId: draft.editionId,
      editionYear: baseline.year,
      revision: pin.revision,
      generation: pin.generation,
    },
    completedAt: outbox.completedAt,
    captureId: capture.id,
    manifestSha256: capture.manifestSha256,
    sourceUrl,
    observedAt: document.observedAt,
    documentSha256: document.sha256,
    startDate: baseline.startDate,
    endDate: baseline.endDate,
    dateSelector: interval.dateSelector,
  };
}

type EventBinding = NonNullable<Awaited<ReturnType<typeof readLineupEventBinding>>>;
type LineupIntent = z.infer<typeof lineupDecisionIntent>;
type Approval = Extract<Awaited<ReturnType<typeof readRecipeApproval>>, { status: "approved" }>;

const credits = lineupDecisionIntent.shape.artists.element.omit({ identitySha256: true });
const eventStamp = z.strictObject({
  eventId: lineupEventProofSha256,
  completedAt: captureTimestamp,
  proofSha256: lineupEventProofSha256,
  additions: z.array(credits).max(MAX_FIELD_VALUES),
});
export type LineupEventStamp = z.infer<typeof eventStamp>;

export function projectLineupEventProof(
  event: LineupReviewEvent,
  binding: EventBinding,
  intent: LineupIntent,
  additions: LineupEventStamp["additions"],
) {
  const { decisionBinding, completedAt, dateSelector: _dateSelector, ...evidence } = binding;
  const proof = {
    ...evidence,
    creditCount: intent.artists.length,
    action: additions.length ? ("additions" as const) : ("noChanges" as const),
    additions,
  };
  return {
    ...proof,
    proofSha256: fingerprint({ version: 1, event, decisionBinding, completedAt, proof, intent }),
  };
}

const approvalMetadata = z.object({
  sourceId: z.string(),
  editionId: z.string(),
  expectedYear: z.int(),
  generation: z.int(),
  reviewScope: z.literal("scopedLineupAdditions"),
  lineupInterval: z.object({
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    cardCount: z.int().min(1).max(MAX_FIELD_VALUES),
    selector: z.string(),
  }),
  lineupEvent: z.unknown().optional(),
});

export async function readLineupEventDecision(
  tx: Prisma.TransactionClient,
  event: LineupReviewEvent,
  binding: EventBinding,
  approval: Approval,
) {
  const { intent, publicationId, auditId } = approval;
  if (
    !("artists" in intent) ||
    intent.captureId !== binding.captureId ||
    intent.manifestSha256 !== binding.manifestSha256
  ) {
    return null;
  }
  const audit = await tx.adminAuditEntry.findUnique({
    where: { id: auditId },
    select: { metadata: true },
  });
  const retained = approvalMetadata.safeParse(audit?.metadata);
  if (!retained.success) return null;
  const { sourceId, editionId, expectedYear, generation, lineupInterval, lineupEvent } =
    retained.data;
  if (
    sourceId !== event.sourceId ||
    editionId !== binding.decisionBinding.editionId ||
    expectedYear !== binding.decisionBinding.editionYear ||
    generation !== binding.decisionBinding.generation ||
    lineupInterval.startDate !== binding.startDate ||
    lineupInterval.endDate !== binding.endDate ||
    lineupInterval.cardCount !== intent.artists.length ||
    lineupInterval.selector !== binding.dateSelector
  ) {
    return null;
  }
  if (lineupEvent === undefined) return { decisionSource: "administrator" as const };
  const parsed = eventStamp.safeParse(lineupEvent);
  if (!parsed.success) return null;
  const stamp = parsed.data;
  const additionsById = new Map(
    stamp.additions.map(({ artistId, billingText }) => [artistId, billingText]),
  );
  const ordered = intent.artists
    .filter(({ artistId }) => additionsById.has(artistId))
    .map(({ artistId, billingText }) => ({ artistId, billingText }));
  if (
    stamp.eventId !== event.eventId ||
    stamp.completedAt !== binding.completedAt ||
    Boolean(publicationId) !== Boolean(stamp.additions.length) ||
    additionsById.size !== stamp.additions.length ||
    fingerprint(ordered) !== fingerprint(stamp.additions) ||
    projectLineupEventProof(event, binding, intent, stamp.additions).proofSha256 !==
      stamp.proofSha256
  ) {
    return null;
  }
  return { decisionSource: "lineupEvent" as const, proofSha256: stamp.proofSha256 };
}

export async function readLineupEventRejection(
  tx: Prisma.TransactionClient,
  event: LineupReviewEvent,
  { captureId, manifestSha256 }: EventBinding,
) {
  const { candidateId, attemptId } = event;
  const receipt = await readRecipeRejectionReceipt(tx, candidateId);
  if (receipt.status === "missing") return null;
  if (
    receipt.status !== "recorded" ||
    receipt.attemptPinId !== attemptId ||
    receipt.intent.captureId !== captureId ||
    receipt.intent.manifestSha256 !== manifestSha256
  ) {
    return "invalid";
  }
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const rejected = matchRecipeRejectionReceipt(candidate, receipt);
  return rejected &&
    (await matchesRecipeStagingAudit(tx, candidateId, {
      captureId,
      manifestSha256,
      attemptPinId: attemptId,
    }))
    ? "verified"
    : "invalid";
}

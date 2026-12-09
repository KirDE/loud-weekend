import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { fingerprint } from "../agent-contract.ts";
import { queueImportEvent } from "../import-event-queue.ts";
import { readActiveRecipe } from "./activation.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "./catalogue-context.ts";
import { RecipeNotApplicableError } from "./drafts.ts";

const identifiers = {
  kind: z.literal("recipe"),
  sourceId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
  attemptId: z.uuidv4(),
};
const review = z.object({
  ...identifiers,
  notice: z.literal("review"),
  candidateId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/),
});
const failure = z.object({
  ...identifiers,
  notice: z.enum(["fetch_error", "parser_error", "recipeEditionDatesMismatch"]),
});
const completion = { completedAt: z.iso.datetime() };
const outbox = z.discriminatedUnion("notice", [
  review.extend(completion),
  failure.extend(completion),
]);

export type RecipeImportEvent = z.infer<typeof outbox>;
export type RecipeDispatchEvent = (z.infer<typeof review> | z.infer<typeof failure>) & {
  eventId: string;
};
export const organizerReviewEvent = z.strictObject({
  ...review.shape,
  eventId: z.string().regex(/^[0-9a-f]{64}$/),
});
export type OrganizerReviewEvent = z.infer<typeof organizerReviewEvent>;

const eventIdentity = (attemptId: string) => "recipe-" + attemptId;
const outboxKey = (attemptId: string) => "import-event-" + eventIdentity(attemptId);
const dispatchIdentity = (
  { kind, sourceId, notice }: RecipeImportEvent,
  generation: number,
  episode: string | Date,
) => fingerprint({ kind, sourceId, generation, notice, episode });

export function queueRecipeImportEvent(
  tx: Prisma.TransactionClient,
  event: Omit<z.infer<typeof review>, "kind"> | Omit<z.infer<typeof failure>, "kind">,
  completedAt: Date,
) {
  return queueImportEvent(
    tx,
    eventIdentity(event.attemptId),
    { ...event, kind: "recipe", completedAt: completedAt.toISOString() },
    completedAt,
  );
}

export async function readRecipeImportEvent(db: PrismaClient, attemptId: string) {
  const row = await db.operationalState.findUnique({
    where: { key: outboxKey(attemptId) },
  });
  const parsed = outbox.safeParse(row?.payload);
  return parsed.success && parsed.data.attemptId === attemptId ? parsed.data : null;
}

export async function readOrganizerReviewEvent(
  tx: Prisma.TransactionClient,
  event: OrganizerReviewEvent,
  generation: number,
) {
  const row = await tx.operationalState.findUnique({ where: { key: outboxKey(event.attemptId) } });
  const envelope = z.object({ status: z.enum(["pending", "done"]) }).safeParse(row?.payload);
  const parsed = outbox.safeParse(row?.payload);
  if (!envelope.success || !parsed.success) return null;
  const { data } = parsed;
  return data.notice === "review" &&
    data.sourceId === event.sourceId &&
    data.attemptId === event.attemptId &&
    data.candidateId === event.candidateId &&
    dispatchIdentity(data, generation, data.candidateId) === event.eventId
    ? data
    : null;
}

export async function prepareRecipeImportEvent(
  db: PrismaClient,
  value: RecipeImportEvent,
  now: Date,
  expected: { outboxKey?: string; dispatchId?: string },
): Promise<{ event?: RecipeDispatchEvent; defer?: Date }> {
  const parsed = outbox.safeParse(value);
  if (!parsed.success) return {};
  const { completedAt, ...dispatch } = parsed.data;
  const { sourceId, attemptId, notice } = dispatch;
  if (expected.outboxKey && expected.outboxKey !== outboxKey(attemptId)) return {};
  return db.$transaction(
    async (tx) => {
      const pin = await tx.recipeAttemptPin.findUnique({ where: { id: attemptId, sourceId } });
      if (!pin || pin.claimedAt > new Date(completedAt)) return {};

      // Protected review repeats its own sealed replay and authorization before
      // any decision can be applied. This read only determines wake-up readiness.
      const selection = await readActiveRecipe(tx, sourceId, "preview").catch((error: unknown) => {
        if (error instanceof RecipeNotApplicableError) return null;
        throw error;
      });
      if (
        selection?.revision !== pin.revision ||
        selection.generation !== pin.generation ||
        !selection.recipe.steps[0].organizerInterval
      )
        return {};
      const source = await tx.festivalSource.findUnique({
        where: {
          id: sourceId,
          enabled: true,
          configurationBackfilledAt: { not: null },
          edition: { recordState: "CURRENT" },
        },
      });
      if (source?.lastAttemptAt?.toISOString() !== completedAt) return {};
      const error = notice === "recipeEditionDatesMismatch" ? "parser_error" : notice;
      const episode = notice === "review" ? dispatch.candidateId : source.failureStartedAt;
      if (
        !episode ||
        (notice !== "review" && (source.lastError !== error || source.consecutiveFailures === 0))
      )
        return {};
      const eventId = dispatchIdentity(parsed.data, pin.generation, episode);
      if (expected.dispatchId && expected.dispatchId !== eventId) return {};

      if (notice === "review") {
        if (source.reviewPinId !== attemptId) return {};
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
                pinId: attemptId,
                recordedBy: RECIPE_WORKER_LABEL,
                expiresAt: { gt: now },
              },
            },
          },
          select: { id: true },
        });
        const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, selection.editionId);
        if (
          !candidate ||
          baseline?.version !== 3 ||
          !catalogueContextMatches(
            await readRecipeCatalogueContext(tx, selection.editionId),
            baseline,
          )
        )
          return {};
      } else {
        if (source.reviewPinId !== null) return {};
        // A date mismatch is bound to the compared interval. Other typed
        // failures are tied to the acknowledged source attempt and health.
        if (notice === "recipeEditionDatesMismatch") {
          const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, selection.editionId);
          const edition = await tx.festivalEdition.findUnique({
            where: { id: selection.editionId, recordState: "CURRENT" },
            select: { startDate: true, endDate: true },
          });
          if (
            baseline?.version !== 3 ||
            !edition ||
            (edition.startDate?.toISOString().slice(0, 10) ?? null) !== baseline.startDate ||
            (edition.endDate?.toISOString().slice(0, 10) ?? null) !== baseline.endDate
          )
            return {};
        }
      }
      if (source.leaseExpiresAt && source.leaseExpiresAt > now)
        return { defer: source.leaseExpiresAt };
      if (
        source.leaseOwner ||
        source.leaseExpiresAt ||
        source.updatedAt.toISOString() !== completedAt
      )
        return {};
      return { event: { ...dispatch, eventId } };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

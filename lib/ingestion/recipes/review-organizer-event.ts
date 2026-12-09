import type { Prisma } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { decodeRecipeCatalogueContext } from "./catalogue-context.ts";
import { RecipeAdministratorRequiredError } from "./drafts.ts";
import { readOrganizerReviewEvent, type OrganizerReviewEvent } from "./import-event.ts";
import { readSealedRecipeManifest, readSealedRecipePair } from "./sealed-replay.ts";

export function requireOrganizerEventOperator(actorId: string) {
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Organizer events require the operator");
}

/** Match immutable event lineage before looking up or returning a terminal decision. */
export async function readOrganizerEventBinding(
  tx: Prisma.TransactionClient,
  event: OrganizerReviewEvent,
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
  const outbox = await readOrganizerReviewEvent(tx, event, pin.generation);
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
    !manifest ||
    manifest.documents.length !== 1 ||
    manifest.expiresAt !== capture.expiresAt.toISOString()
  )
    return null;
  const pair = readSealedRecipePair(draft.binding, draft.recipe, manifest.pairSha256);
  if (!pair?.recipe.steps[0].organizerInterval || draft.revision !== pin.revision) return null;
  const sourceUrl = pair.binding.origin + pair.binding.entryPath;
  const [document] = manifest.documents;
  const baseline = decodeRecipeCatalogueContext(pin.catalogueContext, draft.editionId);
  if (
    !baseline ||
    baseline.version < 3 ||
    baseline.year !== candidate.sourceYear ||
    baseline.year !== pair.binding.editionYear ||
    sourceUrl !== candidate.attempt.requestedUrl ||
    document.url !== sourceUrl ||
    document.format !== "html"
  ) {
    return null;
  }
  return {
    captureId: capture.id,
    manifestSha256: capture.manifestSha256,
    editionId: draft.editionId,
    editionYear: baseline.year,
    revision: pin.revision,
    generation: pin.generation,
    completedAt: outbox.completedAt,
  };
}

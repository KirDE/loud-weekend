import type { PrismaClient } from "@prisma/client";
import type { claimRecipeSourceLease } from "../lease.ts";
import { createRecipeAcquirer } from "./acquisition.ts";
import { readWorkerRecipeDraft, storeWorkerRecipeCaptures } from "./capture-store.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { stageWorkerRecipeReview } from "./review-staging.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

/** Execute only the immutable pair returned by the native claim; never fall back to a legacy parser. */
export async function runClaimedRecipe(
  db: PrismaClient,
  { lease, pin }: Claim,
  input: { sourceCommit: string; trigger: "SCHEDULE" | "MANUAL" },
  requestForBinding = createNativeRecipeRequest,
) {
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const scope = { sourceId: pin.sourceId, revision: pin.revision };
  const { binding, recipe } = await readWorkerRecipeDraft(db, scope, worker);
  const acquire = createRecipeAcquirer(
    requestForBinding(binding),
    Date.now,
    createPostgresRecipeOriginBudget(db),
  );
  const { captures, failures } = await acquire(binding, recipe);
  if (!captures.length) return { status: "noCapture" as const, failures };

  const capture = await storeWorkerRecipeCaptures(db, scope, captures, worker);
  const staging = await stageWorkerRecipeReview(db, { ...input, captureId: capture.id, worker });
  // This boundary does not complete the lease or set freshness. Collection and
  // review disposition are separate, including optional transport failures.
  return { ...staging, captureId: capture.id, failures };
}

import type { PrismaClient } from "@prisma/client";
import { runStoredProgram } from "../recipe-program/stored-verification.ts";
import { programAcquirerFor } from "./acquisition.ts";
import { MAX_RECIPE_CAPTURE_RETENTION_MS } from "./capture.ts";
import type { loadApplicableStoredRecipeDraft } from "./drafts.ts";
import type { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { programCaptureInput, proveProgramHtmlChainCaptures } from "./program-captures.ts";
import { selectedProgramLink } from "./schema.ts";
import { prepareProgramCaptureSet } from "./sealed-replay.ts";
import { databaseOf } from "../../database.ts";

type Draft = Pick<
  Awaited<ReturnType<typeof loadApplicableStoredRecipeDraft>>,
  "binding" | "recipe"
>;

const refused = (reason: "pageUnavailable" | "recipeFailed", detail: string) => ({
  status: "refused" as const,
  reason,
  detail,
});

/** Read the official pages as the importer does and run the stored programs of a draft on them. */
export async function observeRecipeDraft(
  db: PrismaClient,
  draft: Draft,
  requestForBinding: typeof createNativeRecipeRequest,
) {
  const { binding } = draft;
  const acquire = programAcquirerFor(
    binding,
    createPostgresRecipeOriginBudget(databaseOf(db)),
    requestForBinding,
  );
  const { captures, acquisition, failures } = await acquire(binding);
  if (!captures.length || failures.length)
    return refused(
      "pageUnavailable",
      failures.map((item) => `${item.stepId}: ${item.reason}`).join(", "),
    );
  const expiresAt = new Date(
    Math.min(...captures.map(({ observedAt }) => Date.parse(observedAt))) +
      MAX_RECIPE_CAPTURE_RETENTION_MS,
  ).toISOString();
  let chainProof;
  let input;
  let sealed;
  try {
    chainProof =
      binding.linkedHtmlChain || selectedProgramLink(binding) || binding.pageSequence
        ? await proveProgramHtmlChainCaptures(binding, captures)
        : undefined;
    input = programCaptureInput(binding, captures, chainProof);
    sealed = prepareProgramCaptureSet(
      binding,
      draft.recipe,
      captures,
      expiresAt,
      acquisition,
      undefined,
      chainProof,
    );
  } catch {
    return refused("pageUnavailable", "The collected pages do not match the recipe binding");
  }
  const { result, verification } = await runStoredProgram(draft, input);
  if (result.status !== "parsed") return refused("recipeFailed", result.reason);
  return {
    status: "observed" as const,
    input,
    sealed,
    chainProof,
    // The selection validates the number and the type of the receipts for this binding.
    acquisition: acquisition as [(typeof acquisition)[number]],
    expiresAt,
    result,
    verification,
  };
}

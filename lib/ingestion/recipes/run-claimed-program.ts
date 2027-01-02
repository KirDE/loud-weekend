import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import { editionFactsIn } from "../edition-facts.ts";
import { namesNextYear, prepareFollowOnEdition } from "../follow-on-preparation.ts";
import type { claimRecipeSourceLease } from "../lease.ts";
import {
  boundCapturedProgramResult,
  type RecipeProgramDocument,
  type RecipeProgramResult,
} from "../recipe-program/protocol.ts";
import { runStoredProgram } from "../recipe-program/stored-verification.ts";
import { programAcquirerFor } from "./acquisition.ts";
import {
  readWorkerProgramCaptures,
  readWorkerProgramDraft,
  RECIPE_WORKER_LABEL,
  storeWorkerRecipeCaptures,
} from "./capture-store.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
  type ProgramHtmlChainProof,
} from "./program-captures.ts";
import { verifyProgramDocuments } from "./program-review-preview.ts";
import type { ProgramAuthority } from "./program-selection.ts";
import { RecipeReplayError } from "./replay.ts";
import { selectedProgramLink, type RecipeBinding } from "./schema.ts";
import type { ProgramCaptureOutcome } from "./sealed-replay.ts";
import { databaseOf } from "../../database.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

function inspectOutcome(
  result: RecipeProgramResult,
  documents: readonly RecipeProgramDocument[],
  authority: ProgramAuthority,
  baseline: RecipeCatalogueContext | null,
  binding: RecipeBinding,
  verification?: RecipeProgramResult,
): ProgramCaptureOutcome {
  if (result.status === "failed") return result;
  const proof = verifyProgramDocuments(
    result.value,
    documents,
    authority,
    baseline,
    binding,
    verification,
  );
  if (proof.status === "blocked") return { status: "failed", reason: proof.reason };
  if ("candidate" in proof)
    return { status: "candidate", diagnostic: proof.status === "diagnostic" };
  if ("locatorOverride" in proof) {
    return {
      status: "lineupCards",
      ...(proof.locatorOverride && { dateSelector: proof.locatorOverride }),
    };
  }
  const { observation } = proof;
  if ("evidence" in observation) {
    const { interval } = observation;
    if (!interval) throw new Error("Verified executable lineup lacks its interval");
    return { status: "lineup", dateSelector: interval.selector };
  }
  const { startDate, endDate, primaryStatement } = observation;
  return { status: "dates", startDate, endDate, primaryStatement };
}

/** Reproduce an observation from the worker's own sealed input. Stage it only under the current review fence. */
export async function runClaimedProgram(
  db: PrismaClient,
  { lease, pin, catalogueContext }: Claim,
  requestForBinding = createNativeRecipeRequest,
) {
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const scope = { sourceId: pin.sourceId, revision: pin.revision };
  const draft = await readWorkerProgramDraft(databaseOf(db), scope, worker);
  if (pin.program.programSha256 !== draft.programSha256)
    throw new Error("Executable code differs from the native claim approval");
  const { authority } = pin.program;
  if (
    draft.binding.origin + draft.binding.entryPath !== authority.sourceUrl ||
    draft.binding.editionYear !== authority.editionYear
  )
    throw new Error("Executable program authority differs from the native claim binding");

  const retained = await db.importerRecipeCaptureRun.findUnique({
    where: { pinId: worker.id, recordedBy: RECIPE_WORKER_LABEL },
    select: { id: true },
  });
  let capture = retained;
  if (!capture) {
    const acquire = programAcquirerFor(
      draft.binding,
      createPostgresRecipeOriginBudget(databaseOf(db)),
      requestForBinding,
    );
    const collected = await acquire(draft.binding);
    if (!collected.captures.length)
      return { status: "captureUnavailable" as const, failures: collected.failures };
    // The page may already belong to the next year, so do not wait for this year's parser to read it.
    const { editionYear } = draft.binding;
    const [page] = collected.captures;
    if (namesNextYear(page, editionYear)) {
      const { databaseOf } = await import("../../database.ts");
      await prepareFollowOnEdition(databaseOf(db), { ...scope, editionYear }, page);
    }
    if (
      "profile" in authority &&
      (editionFactsIn(authority.evidenceAuthority) ||
        authority.evidenceAuthority.storedVerification?.diagnosticOnly) &&
      collected.acquisition[0].contentType !== "text/html"
    )
      return {
        status: "captureUnavailable" as const,
        failures: [{ stepId: "entry", reason: "unexpectedContentType" as const }],
      };
    const chain = draft.binding.linkedHtmlChain;
    let chainProof: ProgramHtmlChainProof | undefined;
    const chooser = selectedProgramLink(draft.binding);
    if (chain || chooser || draft.binding.pageSequence) {
      try {
        chainProof = await proveProgramHtmlChainCaptures(draft.binding, collected.captures);
      } catch (error) {
        if (!(error instanceof RecipeReplayError)) throw error;
        return {
          status: "captureUnavailable" as const,
          failures: [
            {
              stepId: chain?.second.role ?? chooser?.role ?? "entry",
              reason: "linkEvidence" as const,
            },
          ],
        };
      }
    }
    const input = programCaptureInput(draft.binding, collected.captures, chainProof);
    const { result, verification } = await runStoredProgram(draft, input);
    const execution = boundCapturedProgramResult(result, verification);
    const outcome = inspectOutcome(
      execution.result,
      input.documents,
      authority,
      catalogueContext,
      draft.binding,
      execution.verification,
    );
    capture = await storeWorkerRecipeCaptures(
      databaseOf(db),
      scope,
      collected.captures,
      worker,
      collected.acquisition,
      { ...execution, outcome },
      chainProof,
    );
  }

  const captured = await databaseOf(db).transaction(
    (tx) => readWorkerProgramCaptures(tx, capture.id, worker, new Date().toISOString()),
    { timeout: PROGRAM_TRANSACTION_MS },
  );
  if (captured.status !== "verified")
    return { status: "captureInvalid" as const, captureId: capture.id, failure: captured.status };
  if (captured.programSha256 !== draft.programSha256)
    throw new Error("Retained executable program differs from the native draft");
  const input = programCaptureInput(draft.binding, captured.captures, captured.chainProof);
  const outcome = inspectOutcome(
    captured.programResult,
    input.documents,
    authority,
    captured.catalogueContext,
    draft.binding,
    captured.verificationResult,
  );
  if (!isDeepStrictEqual(outcome, captured.programOutcome)) {
    return {
      status: "captureInvalid" as const,
      captureId: capture.id,
      failure: "outcomeMismatch" as const,
    };
  }
  const evidence = {
    captureId: capture.id,
    manifestSha256: captured.manifestSha256,
    catalogueContext: captured.catalogueContext,
  };
  if (outcome.status === "failed")
    return { status: "programFailed" as const, reason: outcome.reason, ...evidence };
  return { status: "verified" as const, ...evidence };
}

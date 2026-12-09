import { isDeepStrictEqual } from "node:util";
import type { PrismaClient } from "@prisma/client";
import type { claimRecipeSourceLease } from "../lease.ts";
import {
  verifyProgramLineupEvidence,
  type ProgramLineupAuthority,
} from "../recipe-program/evidence.ts";
import type { RecipeProgramDocument, RecipeProgramResult } from "../recipe-program/protocol.ts";
import { runRecipeProgram } from "../recipe-program/runner.ts";
import { createProgramAcquirer } from "./acquisition.ts";
import {
  readWorkerProgramCaptures,
  readWorkerProgramDraft,
  RECIPE_WORKER_LABEL,
  storeWorkerRecipeCaptures,
} from "./capture-store.ts";
import { createNativeRecipeRequest } from "./native-transport.ts";
import { createPostgresRecipeOriginBudget } from "./postgres-origin-budget.ts";
import { programCaptureInput } from "./program-captures.ts";

type Claim = NonNullable<Awaited<ReturnType<typeof claimRecipeSourceLease>>>;

function inspectOutcome(
  result: RecipeProgramResult,
  document: RecipeProgramDocument,
  authority: ProgramLineupAuthority,
) {
  const proof =
    result.status === "failed"
      ? { status: "programFailed" as const, reason: result.reason }
      : verifyProgramLineupEvidence(result.value, document, authority);
  if (proof.status !== "verified") {
    return { proof, outcome: { status: "failed" as const, reason: proof.reason } };
  }
  const { interval } = proof.observation;
  if (!interval) throw new Error("Verified executable lineup lacks its interval");
  return { proof, outcome: { status: "lineup" as const, dateSelector: interval.selector } };
}

/** Reproduce an observation from the worker's own sealed input. Stage it only under the current review fence. */
export async function runClaimedProgram(
  db: PrismaClient,
  { lease, pin }: Claim,
  requestForBinding = createNativeRecipeRequest,
) {
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const scope = { sourceId: pin.sourceId, revision: pin.revision };
  const draft = await readWorkerProgramDraft(db, scope, worker);
  if (!pin.program || pin.program.programSha256 !== draft.programSha256)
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
    const acquire = createProgramAcquirer(
      requestForBinding(draft.binding),
      createPostgresRecipeOriginBudget(db),
    );
    const collected = await acquire(draft.binding);
    if (!collected.captures.length)
      return { status: "captureUnavailable" as const, failures: collected.failures };
    const input = programCaptureInput(draft.binding, collected.captures);
    const result = await runRecipeProgram(draft.recipe.source, input);
    const { outcome } = inspectOutcome(result, input.documents[0], authority);
    capture = await storeWorkerRecipeCaptures(
      db,
      scope,
      collected.captures,
      worker,
      collected.acquisition,
      undefined,
      { result, outcome },
    );
  }

  const captured = await db.$transaction((tx) =>
    readWorkerProgramCaptures(tx, capture.id, worker, new Date().toISOString()),
  );
  if (captured.status !== "verified")
    return { status: "captureInvalid" as const, captureId: capture.id, failure: captured.status };
  if (captured.programSha256 !== draft.programSha256)
    throw new Error("Retained executable program differs from the native draft");
  const input = programCaptureInput(draft.binding, captured.captures);
  const { proof, outcome } = inspectOutcome(captured.programResult, input.documents[0], authority);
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
  return { ...proof, ...evidence };
}

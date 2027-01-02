import type { Prisma } from "@prisma/client";
import { createIngestionRun, finishIngestionRun } from "../repository.ts";
import type { CaptureFailure } from "./capture.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { within } from "../../transaction-bridge.ts";

export const archiveFailureAction = "ingestion.recipe.archive-fetch-failed";

/** Record an archive HTTP failure only inside the exact native failure acknowledgement. */
export async function recordFailedArchiveCheck(
  tx: Prisma.TransactionClient,
  input: {
    sourceId: string;
    attemptPinId: string;
    revision: number;
    generation: number;
    startedAt: Date;
    endedAt: Date;
    trigger: "SCHEDULE" | "MANUAL";
    sourceCommit: string;
    failure?: CaptureFailure;
  },
) {
  const {
    sourceId,
    attemptPinId,
    revision,
    generation,
    startedAt,
    endedAt,
    trigger,
    sourceCommit,
    failure,
  } = input;
  const source = await tx.festivalSource.findUniqueOrThrow({
    where: { id: sourceId },
    select: { festivalSlug: true, url: true },
  });
  const run = await createIngestionRun(await within(tx), {
    trigger,
    totalSources: 1,
    sourceCommit,
    startedAt,
  });
  const { id } = await tx.ingestionAttempt.create({
    data: {
      runId: run.id,
      festivalSlug: source.festivalSlug,
      requestedUrl: source.url,
      ...(failure?.reason === "http" && { httpStatus: failure.status }),
      durationMs: endedAt.getTime() - startedAt.getTime(),
      startedAt,
      endedAt,
      error: "Recipe collection: fetch_error",
      status: "FAILED",
      parserVersions: { recipe: revision },
    },
    select: { id: true },
  });
  await finishIngestionRun(await within(tx), run.id, endedAt);
  await tx.adminAuditEntry.create({
    data: {
      actorLabel: RECIPE_WORKER_LABEL,
      action: archiveFailureAction,
      target: id,
      metadata: { sourceId, attemptPinId, revision, generation, ...(failure && { failure }) },
    },
  });
}

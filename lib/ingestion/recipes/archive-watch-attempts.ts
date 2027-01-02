import type { DatabaseReader } from "../../database.ts";
import { createIngestionRun, finishIngestionRun } from "../repository.ts";
import type { CaptureFailure } from "./capture.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";

export const archiveFailureAction = "ingestion.recipe.archive-fetch-failed";

/** Record an archive HTTP failure only inside the exact native failure acknowledgement. */
export async function recordFailedArchiveCheck(
  tx: DatabaseReader,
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
  const { AdminAuditEntry, FestivalSource, IngestionAttempt } = tx.orm.public;
  const source = await FestivalSource.where({ id: sourceId })
    .select("festivalSlug", "url")
    .firstOrThrow();
  const run = await createIngestionRun(tx, {
    trigger,
    totalSources: 1,
    sourceCommit,
    startedAt,
  });
  const { id } = await IngestionAttempt.select("id").create({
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
  });
  await finishIngestionRun(tx, run.id, endedAt);
  await AdminAuditEntry.create({
    actorLabel: RECIPE_WORKER_LABEL,
    action: archiveFailureAction,
    target: id,
    metadata: { sourceId, attemptPinId, revision, generation, ...(failure && { failure }) },
  });
}

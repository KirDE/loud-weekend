import type { Prisma, PrismaClient } from "@prisma/client";
import { publishLockedProgramCandidate } from "../../lib/catalog/publication.ts";
import type { PublishedNotificationEvent } from "../../lib/ingestion/notification-events.ts";
import { createIngestionRun, recordIngestionCandidate } from "../../lib/ingestion/repository.ts";
import type { IngestionResult } from "../../lib/ingestion/types.ts";
import { within } from "../../lib/transaction-bridge.ts";

/** Persist a result as the due worker does, under a stored recipe with one entry page. */
export async function stageCandidate(
  db: PrismaClient,
  result: IngestionResult,
  { endedAt = new Date(result.fetchedAt), sourceCommit = "test", finalUrl = result.sourceUrl } = {},
) {
  const { festivalSlug, sourceUrl } = result;
  return db.$transaction(async (tx) => {
    const edition = await tx.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: festivalSlug }, recordState: "CURRENT" },
    });
    const source = await tx.festivalSource.upsert({
      where: { festivalSlug_url: { festivalSlug, url: sourceUrl } },
      create: {
        festivalSlug,
        url: sourceUrl,
        festivalId: edition.festivalId,
        editionId: edition.id,
        editionYear: edition.year,
        strategies: ["manual_review"],
        parserKey: "manual_review",
        refreshPolicy: "daily",
        cadenceSeconds: 86_400,
        enabled: true,
      },
      update: {},
    });
    const { origin, pathname, search } = new URL(sourceUrl);
    const key = { sourceId: source.id, revision: 1 };
    await tx.importerRecipeDraft.upsert({
      where: { sourceId_revision: key },
      create: {
        ...key,
        editionId: edition.id,
        binding: {
          version: 1,
          bindingId: "staged-fixture",
          revision: 1,
          editionYear: edition.year,
          origin,
          entryPath: pathname + search,
          documentPaths: [pathname + search],
        },
        recipe: {},
      },
      update: {},
    });
    const capture = await tx.importerRecipeCaptureRun.create({
      data: {
        ...key,
        recordedBy: "test",
        recordedAt: endedAt,
        expiresAt: new Date(endedAt.getTime() + 86_400_000),
        manifest: {},
        manifestSha256: "0".repeat(64),
      },
    });
    const run = await createIngestionRun(await within(tx), {
      trigger: "TEST",
      sourceCommit,
      totalSources: 1,
    });
    const attempt = await tx.ingestionAttempt.create({
      data: {
        runId: run.id,
        recipeCaptureId: capture.id,
        festivalSlug,
        requestedUrl: sourceUrl,
        finalUrl,
        httpStatus: 200,
        startedAt: endedAt,
        endedAt,
        durationMs: 0,
        parserVersions: { recipe: 1 },
        status: result.reviewReasons.length
          ? "REVIEW"
          : result.publishable
            ? "PUBLISHABLE"
            : "UNCHANGED",
      },
    });
    await recordIngestionCandidate(await within(tx), {
      runId: run.id,
      attemptId: attempt.id,
      festivalSlug,
      sourceYear: edition.year,
      result,
    });
    return attempt;
  });
}

/** Publish through the same locked writer as the due worker. */
export async function publishStaged(
  db: PrismaClient,
  input: {
    attemptId: string;
    result: IngestionResult;
    sourceCommit: string;
    notificationEvents?: PublishedNotificationEvent[];
  },
) {
  const { recipeCapture } = await db.ingestionAttempt.findUniqueOrThrow({
    where: { id: input.attemptId },
    select: { recipeCapture: { select: { id: true, draft: { select: { editionId: true } } } } },
  });
  return db.$transaction(
    async (tx: Prisma.TransactionClient) =>
      publishLockedProgramCandidate(await within(tx), {
        notificationEvents: [],
        ...input,
        captureId: recipeCapture!.id,
        editionId: recipeCapture!.draft.editionId,
      }),
    { isolationLevel: "Serializable", timeout: 30_000 },
  );
}

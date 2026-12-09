import { Prisma, type PrismaClient } from "@prisma/client";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { isPrismaSerializationConflict } from "../../prisma-errors.ts";
import {
  archiveHoldProof,
  readArchiveEventHold,
  recordArchiveEventHold,
  type ArchiveEventCase,
} from "./archive-event-hold.ts";
import { RecipeAdministratorRequiredError } from "./drafts.ts";
import { readRecipeImportEvent } from "./import-event.ts";
import { lockRecipeReviewAdministrator, readArchiveCaseSnapshot } from "./review-preflight.ts";

type ArchiveCommand = { actorId: string; case: ArchiveEventCase } & (
  { operation: "inspectArchiveEvent" } | { operation: "holdArchiveEvent"; proofSha256: string }
);
const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });
const MAX_HOLD_ATTEMPTS = 4;

function archiveHoldSerializationAbort(error: unknown) {
  if (isPrismaSerializationConflict(error)) return true;
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    const adapter = error.meta?.driverAdapterError as
      { cause?: { originalCode?: string } } | undefined;
    return (adapter?.cause?.originalCode ?? error.meta?.code) === "40P01";
  }
  // The driver can throw directly when a serializable commit aborts.
  if (!(error instanceof Error) || error.name !== "DriverAdapterError") return false;
  const code = (error.cause as { originalCode?: string } | undefined)?.originalCode;
  return code === "40001" || code === "40P01";
}

/** The archive operator can leave a case for human review and cannot apply a decision. */
export async function reviewArchiveEvent(db: PrismaClient, command: ArchiveCommand) {
  const { actorId, case: event } = command;
  if (actorId !== OPERATOR_ID)
    throw new RecipeAdministratorRequiredError("Archive events require the operator");
  const hold = command.operation === "holdArchiveEvent";
  const run = () =>
    db.$transaction(
      async (tx) => {
        await lockRecipeReviewAdministrator(tx, actorId);
        const previous = await readArchiveEventHold(tx, event);
        if (previous.status === "recorded") {
          return !hold || command.proofSha256 === previous.proofSha256
            ? previous.receipt
            : blocked("decisionConflict");
        }
        if (previous.status === "invalid") return blocked("eventMismatch");

        const current = await readArchiveCaseSnapshot(tx, { ...event, actorId }, hold);
        if (current.status === "notFound") return blocked("eventMismatch");
        if (current.status === "rejected") return blocked("candidateRejected");
        if (current.status === "pendingBlocked") return blocked(current.reason);
        const { episode, match, archiveWatch } = current;
        const outbox = await readRecipeImportEvent(tx, episode.attemptPinId);
        if (
          outbox?.profile !== "archive" ||
          outbox.sourceId !== episode.sourceId ||
          outbox.candidateId !== episode.candidateId ||
          outbox.completedAt !== match.completedAt
        )
          return blocked("eventMismatch");
        const proofSha256 = archiveHoldProof(episode);
        if (hold) {
          return command.proofSha256 === proofSha256
            ? recordArchiveEventHold(tx, episode)
            : blocked("archiveProofChanged");
        }
        const [document] = match.preview.documents;
        return {
          status: "ready" as const,
          ...event,
          editionId: episode.editionId,
          editionYear: match.preview.editionYear,
          revision: episode.revision,
          generation: episode.generation,
          attemptId: episode.attemptPinId,
          candidateId: episode.candidateId,
          captureId: episode.captureId,
          manifestSha256: episode.manifestSha256,
          sourceUrl: document.url,
          documentSha256: document.documentSha256,
          observedAt: document.observedAt,
          reason: archiveWatch.reason,
          proofSha256,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  if (!hold) return run();
  for (let attempt = 1; attempt < MAX_HOLD_ATTEMPTS; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!archiveHoldSerializationAbort(error)) throw error;
    }
  }
  return run();
}

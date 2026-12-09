import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { fingerprint } from "../agent-contract.ts";
import {
  archiveEpisodeEventId,
  archiveEpisodeId,
  archiveReviewEpisode,
  type ArchiveEpisode,
} from "./archive-review-episode.ts";
import { matchesRecipeStagingAudit } from "./review-receipt.ts";

export const archiveEventCase = archiveReviewEpisode
  .pick({ sourceId: true })
  .extend({ eventId: archiveEpisodeId });
export type ArchiveEventCase = z.infer<typeof archiveEventCase>;
const action = "ingestion.recipe.hold-archive-event";

const holdMetadata = z.strictObject({
  episode: archiveReviewEpisode,
  proofSha256: archiveEpisodeId,
});

export const archiveHoldProof = (episode: ArchiveEpisode) =>
  fingerprint({ version: 1, action, episode });

const holdReceipt = (event: ArchiveEventCase, candidateId: string, auditId: string) => ({
  status: "held" as const,
  ...event,
  candidateId,
  auditId,
  reason: "evidenceUncertain" as const,
});

export async function readArchiveEventHold(tx: Prisma.TransactionClient, event: ArchiveEventCase) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action, target: event.eventId, resourceKey: event.sourceId, resourceKind: null },
    select: { id: true, actorId: true, resourceKey: true, metadata: true },
    take: 2,
  });
  if (!audit) return { status: "missing" as const };
  const record = holdMetadata.safeParse(audit.metadata);
  if (
    duplicate ||
    audit.actorId !== OPERATOR_ID ||
    audit.resourceKey !== event.sourceId ||
    !record.success
  )
    return { status: "invalid" as const };
  const { episode, proofSha256 } = record.data;
  if (
    episode.sourceId !== event.sourceId ||
    archiveEpisodeEventId(episode) !== event.eventId ||
    proofSha256 !== archiveHoldProof(episode) ||
    !(await matchesRecipeStagingAudit(tx, episode.candidateId, episode))
  )
    return { status: "invalid" as const };
  return {
    status: "recorded" as const,
    proofSha256,
    receipt: holdReceipt(event, episode.candidateId, audit.id),
  };
}

/** Call only with the exact current candidate and native decision fence locked. */
export async function recordArchiveEventHold(
  tx: Prisma.TransactionClient,
  episode: ArchiveEpisode,
) {
  const event = { sourceId: episode.sourceId, eventId: archiveEpisodeEventId(episode) };
  const audit = await tx.adminAuditEntry.create({
    data: {
      actorId: OPERATOR_ID,
      actorLabel: "archive-event-operator",
      action,
      target: event.eventId,
      resourceKey: event.sourceId,
      metadata: { episode, proofSha256: archiveHoldProof(episode) },
    },
    select: { id: true },
  });
  return holdReceipt(event, episode.candidateId, audit.id);
}

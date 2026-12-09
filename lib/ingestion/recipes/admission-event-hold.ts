import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { captureTimestamp } from "./capture.ts";
import type { AdmissionReviewEvent } from "./import-event.ts";

const action = "ingestion.recipe.hold-admission-event";
const metadataSchema = z.strictObject({
  event: z.unknown(),
  completedAt: captureTimestamp,
  decisionSha256: z.string().regex(/^[0-9a-f]{64}$/),
  reason: z.literal("evidenceUncertain"),
});

export async function readAdmissionEventHold(
  tx: Prisma.TransactionClient,
  event: AdmissionReviewEvent,
  completedAt: string,
) {
  const [audit, duplicate] = await tx.adminAuditEntry.findMany({
    where: { action, target: event.candidateId },
    select: { id: true, actorId: true, metadata: true },
    take: 2,
  });
  if (!audit) return { status: "missing" as const };
  const metadata = metadataSchema.safeParse(audit.metadata);
  if (
    duplicate ||
    audit.actorId !== OPERATOR_ID ||
    !metadata.success ||
    metadata.data.completedAt !== completedAt ||
    !isDeepStrictEqual(metadata.data.event, event)
  )
    return { status: "invalid" as const };
  return {
    status: "recorded" as const,
    auditId: audit.id,
    decisionSha256: metadata.data.decisionSha256,
  };
}

export async function recordAdmissionEventHold(
  tx: Prisma.TransactionClient,
  event: AdmissionReviewEvent,
  completedAt: string,
  decisionSha256: string,
) {
  const metadata = metadataSchema.parse({
    event,
    completedAt,
    decisionSha256,
    reason: "evidenceUncertain",
  });
  const audit = await tx.adminAuditEntry.create({
    data: {
      actorId: OPERATOR_ID,
      actorLabel: "admission-event-operator",
      action,
      target: event.candidateId,
      metadata: { ...metadata, event },
    },
    select: { id: true },
  });
  return { status: "blocked" as const, reason: metadata.reason, auditId: audit.id };
}

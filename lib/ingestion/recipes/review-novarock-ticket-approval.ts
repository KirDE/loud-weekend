import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publishReviewedEditionTickets } from "../../catalog/publication.ts";
import { lockNovarockTicketPlan } from "./review-novarock-tickets.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";

export const novarockTicketApprovalAction = "ingestion.recipe.approve-novarock-tickets";
const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const novarockTicketApprovalIntent = z.strictObject({
  action: z.literal("recipe.review-novarock-tickets.v1"),
  candidateId: id,
  captureId: id,
  manifestSha256: digest,
  sourceId: id,
  pinId: id,
  editionId: id,
  editionYear: z.number().int().min(2000).max(2100),
  baselineSha256: digest,
  editionProofSha256: digest,
  decisionSha256: digest,
});
const receiptSchema = z.object({
  version: z.literal(1),
  intent: novarockTicketApprovalIntent,
  changedFields: z.array(z.enum(["ticketStatus", "ticketsUrl"])).max(2),
  publicationId: id.nullable(),
});
const blocked = (reason: "decisionConflict") => ({ status: "blocked" as const, reason });
const approved = (auditId: string, publicationId: string | null) => ({
  status: "approved" as const,
  auditId,
  publicationId,
});

/** Ticket-only decision. The generic candidate and the lineup approval receipt are not written. */
export function approveNovarockTickets(db: PrismaClient, actorId: string, input: unknown) {
  const intent = novarockTicketApprovalIntent.parse(input);
  const { candidateId, captureId, manifestSha256 } = intent;
  const publicationKey = `recipe-review-novarock-tickets:${candidateId}`;
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      // The audit predicate and insertion share a serializable transaction, including no-ops.
      const [existing, duplicate] = await tx.adminAuditEntry.findMany({
        where: { action: novarockTicketApprovalAction, target: candidateId },
        select: { id: true, actorId: true, metadata: true },
        take: 2,
      });
      if (existing) {
        const decoded = receiptSchema.safeParse(existing.metadata);
        if (
          duplicate ||
          existing.actorId !== actorId ||
          !decoded.success ||
          !isDeepStrictEqual(decoded.data.intent, intent)
        )
          return blocked("decisionConflict");
        const { publicationId, changedFields } = decoded.data;
        const publication = await tx.catalogPublication.findUnique({
          where: { sourceId: publicationKey },
          select: { id: true, source: true, editionYear: true, fields: true, evidence: true },
        });
        if (
          (publication?.id ?? null) !== publicationId ||
          (changedFields.length === 0) !== (publicationId === null) ||
          (publication &&
            (publication.source !== "INGESTION" ||
              publication.editionYear !== intent.editionYear ||
              !isDeepStrictEqual([...publication.fields].sort(), [...changedFields].sort()) ||
              !isDeepStrictEqual(
                (publication.evidence as { intent?: unknown } | null)?.intent,
                intent,
              )))
        )
          return blocked("decisionConflict");
        return approved(existing.id, publicationId);
      }

      const plan = await lockNovarockTicketPlan(
        tx,
        { candidateId, captureId, manifestSha256, actorId },
        intent,
      );
      if (plan.status !== "planned") return plan;
      const evidence = { intent, document: plan.document, editionProof: plan.editionProof };
      const publication = plan.changedFields.length
        ? await publishReviewedEditionTickets(tx, {
            sourceId: publicationKey,
            editionId: intent.editionId,
            editionYear: intent.editionYear,
            festivalSlug: plan.festivalSlug,
            before: plan.before,
            ticketStatus: plan.after.ticketStatus === "AVAILABLE" ? "available" : "sold_out",
            officialPage: plan.officialPage,
            reviewedAt: new Date(plan.checkedAt),
            evidence,
          })
        : null;
      if (
        !isDeepStrictEqual([...(publication?.fields ?? [])].sort(), [...plan.changedFields].sort())
      )
        throw new Error("Ticket publication did not match the reviewed changes");
      const publicationId = publication?.id ?? null;
      const receipt = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: novarockTicketApprovalAction,
          target: candidateId,
          beforeValue: plan.before,
          afterValue: plan.after,
          metadata: { ...evidence, version: 1, changedFields: plan.changedFields, publicationId },
        },
        select: { id: true },
      });
      return approved(receipt.id, publicationId);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

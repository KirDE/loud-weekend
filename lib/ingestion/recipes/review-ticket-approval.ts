import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publishReviewedTicketStatus } from "../../catalog/publication.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { lockRecipeTicketPlan } from "./review-ticket-plan.ts";

export const recipeTicketApprovalAction = "ingestion.recipe.approve-ticket-status";
const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const ticketIntent = z.strictObject({
  action: z.literal("recipe.review-ticket-status.v1"),
  candidateId: id,
  captureId: id,
  manifestSha256: digest,
  sourceId: id,
  pinId: id,
  editionId: id,
  editionYear: z.number().int().min(1000).max(9999),
  baselineSha256: digest,
  decisionSha256: digest,
});
const receiptSchema = z.strictObject({
  version: z.literal(1),
  intent: ticketIntent,
  changed: z.boolean(),
  publicationId: id.nullable(),
});
const conflict = { status: "blocked", reason: "decisionConflict" } as const;
const approved = (auditId: string, publicationId: string | null) =>
  ({ status: "approved", auditId, publicationId }) as const;

/** Internal status-only decision. Never updates the candidate or grants lineup approval. */
export function approveRecipeTicketStatus(db: PrismaClient, actorId: string, submitted: unknown) {
  const intent = ticketIntent.parse(submitted);
  const { candidateId, captureId, manifestSha256 } = intent;
  const sourceId = `recipe-review-ticket-status:${candidateId}`;
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      // The audit predicate, candidate fence and receipt insert share a serializable snapshot.
      const [existing, duplicate] = await tx.adminAuditEntry.findMany({
        where: { action: recipeTicketApprovalAction, target: candidateId },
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
          return conflict;
        const { publicationId, changed } = decoded.data;
        const publication = await tx.catalogPublication.findUnique({
          where: { sourceId },
          select: { id: true, source: true, editionYear: true, fields: true, evidence: true },
        });
        if (
          changed !== (publicationId !== null) ||
          (publication?.id ?? null) !== publicationId ||
          (publication &&
            (publication.source !== "INGESTION" ||
              publication.editionYear !== intent.editionYear ||
              !isDeepStrictEqual(publication.fields, ["ticketStatus"]) ||
              !isDeepStrictEqual(
                (publication.evidence as { intent?: unknown } | null)?.intent,
                intent,
              )))
        )
          return conflict;
        return approved(existing.id, publicationId);
      }

      const plan = await lockRecipeTicketPlan(
        tx,
        { candidateId, captureId, manifestSha256, actorId },
        intent,
      );
      if (plan.status !== "planned") return plan;
      const evidence = { intent, proof: plan.proof };
      const publication = plan.changed
        ? await publishReviewedTicketStatus(tx, {
            sourceId,
            editionId: intent.editionId,
            editionYear: intent.editionYear,
            festivalSlug: plan.festivalSlug,
            before: plan.before,
            after: plan.after,
            document: plan.proof.stock.evidence,
            excerpt: plan.proof.stock.excerpt,
            reviewedAt: plan.checkedAt,
            evidence,
          })
        : null;
      if (plan.changed && !publication)
        throw new Error("Reviewed ticket status publication missing");
      const publicationId = publication?.id ?? null;
      const receipt = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: recipeTicketApprovalAction,
          target: candidateId,
          beforeValue: { ticketStatus: plan.before },
          afterValue: { ticketStatus: plan.after },
          metadata: { version: 1, intent, changed: plan.changed, publicationId },
        },
        select: { id: true },
      });
      return approved(receipt.id, publicationId);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

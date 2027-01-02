import type { Prisma } from "@prisma/client";
import { z } from "zod";

/** The audit entry that makes a submission a request of a visitor. */
export const publicRequest = {
  action: "SUBMITTED",
  detail: { source: "public-form" },
} satisfies Prisma.FestivalSubmissionAuditCreateWithoutSubmissionInput;

const fromForm = z.object({ source: z.literal(publicRequest.detail.source) });
const waitsForAnnouncement = z.object({ cause: z.literal("editionNotAnnounced") });

/**
 * A visitor asks for a festival that has a submission already. A suggestion becomes a request, and a request that
 * was declined only because the edition was not announced yet is open again.
 */
export async function repeatRequest(tx: Prisma.TransactionClient, submissionId: string) {
  const audit = await tx.festivalSubmissionAudit.findMany({
    where: { submissionId, action: { in: [publicRequest.action, "REJECTED"] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const requested = audit.some(
    ({ action, detail }) => action === publicRequest.action && fromForm.safeParse(detail).success,
  );
  const declined = audit.findLast(({ action }) => action === "REJECTED");
  const reopened =
    waitsForAnnouncement.safeParse(declined?.detail).success &&
    (
      await tx.festivalSubmission.updateMany({
        where: { id: submissionId, status: "REJECTED" },
        data: { status: "PENDING", reviewedAt: null, reviewedById: null, reviewNote: null },
      })
    ).count > 0;
  if (!requested || reopened)
    await tx.festivalSubmissionAudit.create({ data: { submissionId, ...publicRequest } });
  // Whoever asks again gets a new mail. The others have their answer.
  return reopened;
}

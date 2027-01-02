import { z } from "zod";
import type { DatabaseReader } from "../database.ts";

/** The audit entry that makes a submission a request of a visitor. */
export const publicRequest = {
  action: "SUBMITTED",
  detail: { source: "public-form" },
} as const;

const fromForm = z.object({ source: z.literal(publicRequest.detail.source) });
const waitsForAnnouncement = z.object({ cause: z.literal("editionNotAnnounced") });

/**
 * A visitor asks for a festival that has a submission already. A suggestion becomes a request, and a request that
 * was declined only because the edition was not announced yet is open again.
 */
export async function repeatRequest(tx: DatabaseReader, submissionId: string) {
  const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
  const audit = await FestivalSubmissionAudit.where({ submissionId })
    .where((entry) => entry.action.in([publicRequest.action, "REJECTED"]))
    .orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()])
    .all();
  const requested = audit.some(
    ({ action, detail }) => action === publicRequest.action && fromForm.safeParse(detail).success,
  );
  const declined = audit.findLast(({ action }) => action === "REJECTED");
  const reopened =
    waitsForAnnouncement.safeParse(declined?.detail).success &&
    (await FestivalSubmission.where({ id: submissionId, status: "REJECTED" }).updateAndCount({
      status: "PENDING",
      reviewedAt: null,
      reviewedById: null,
      reviewNote: null,
    })) > 0;
  if (!requested || reopened)
    await FestivalSubmissionAudit.create({ submissionId, ...publicRequest });
  // Whoever asks again gets a new mail. The others have their answer.
  return reopened;
}

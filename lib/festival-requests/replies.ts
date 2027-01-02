import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publicEditionWhere } from "../catalog/season-attendance.ts";
import { sendEmail } from "../email-webhook.ts";
import { isLanguage } from "../language-preference.ts";
import { readSubmissionEditionLink } from "../submission-edition-link.ts";
import { submissionDigest } from "../submission-fingerprint.ts";
import { declineCause } from "./decision.ts";
import { outcomeMessage, type RequestOutcome } from "./outcome-message.ts";

const hour = 3_600_000;
const perTick = 10;
/** A request without an outcome does not keep the address for longer. */
export const replyAddressDays = 90;

/** The reply address of the form. An empty field asks for no reply. */
export const replyAddress = z
  .union([z.literal("").transform(() => undefined), z.email().max(254)])
  .optional();

/** One reply per request and address, also if the visitor sends the form again. */
export async function requestReply(
  tx: Prisma.TransactionClient,
  submissionId: string,
  { email, language, salt }: { email: string; language: unknown; salt: string },
) {
  await tx.festivalSubmissionReply.createMany({
    data: {
      submissionId,
      addressHash: submissionDigest(`${salt}:${email.toLowerCase()}`),
      email,
      language: isLanguage(language) ? language : "en",
    },
    skipDuplicates: true,
  });
}

const withRequest = {
  submission: { include: { audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } } },
} satisfies Prisma.FestivalSubmissionReplyInclude;
type Reply = Prisma.FestivalSubmissionReplyGetPayload<{ include: typeof withRequest }>;

/** The outcome of a request. Null: no decision yet, or its festival is not public yet. */
async function readOutcome(
  db: PrismaClient,
  { status, audit }: Reply["submission"],
  appUrl: string,
): Promise<RequestOutcome | null> {
  if (status === "REJECTED") {
    const detail = audit.findLast(({ action }) => action === "REJECTED")?.detail;
    const cause = z.object({ cause: declineCause }).safeParse(detail).data?.cause ?? null;
    return { kind: "declined", cause };
  }
  const link = readSubmissionEditionLink(audit);
  if (status !== "APPROVED" || !link) return null;
  const edition = await db.festivalEdition.findFirst({
    where: { id: link.editionId, ...publicEditionWhere },
    select: { year: true, recordState: true, festival: { select: { slug: true, name: true } } },
  });
  if (!edition) return null;
  const { slug, name } = edition.festival;
  const path = `/festivals/${slug}/${edition.recordState === "CURRENT" ? "" : `${edition.year}/`}`;
  return { kind: "listed", festival: name, year: edition.year, url: new URL(path, appUrl).href };
}

async function requirePublicPage(url: string, request: typeof fetch) {
  const page = await request(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  await page.body?.cancel();
  if (page.status !== 200) throw new Error(`The festival page returned ${page.status}`);
}

/** Tell the requesters the outcome of their requests and forget their addresses. */
export async function sendRequestReplies(db: PrismaClient, now = new Date(), request = fetch) {
  await db.festivalSubmissionReply.updateMany({
    where: {
      email: { not: null },
      requestedAt: { lt: new Date(now.getTime() - replyAddressDays * 24 * hour) },
    },
    data: { email: null },
  });
  const appUrl = process.env.APP_URL;
  const result = { delivered: 0, failed: 0 };
  if (!appUrl) return result;
  const due = await db.festivalSubmissionReply.findMany({
    where: {
      email: { not: null },
      nextAttemptAt: { lte: now },
      submission: { status: { not: "PENDING" } },
    },
    include: withRequest,
    orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
    take: perTick,
  });
  for (const { id, email, language, attempts, nextAttemptAt, submission } of due) {
    const outcome = await readOutcome(db, submission, appUrl);
    const delay = outcome ? Math.min(2 ** attempts * hour, 24 * hour) : hour;
    // The next attempt is set first, so a second run or a lost answer cannot send the mail twice at once.
    const { count } = await db.festivalSubmissionReply.updateMany({
      where: { id, nextAttemptAt, email: { not: null } },
      data: {
        nextAttemptAt: new Date(now.getTime() + delay),
        attempts: outcome ? attempts + 1 : attempts,
      },
    });
    if (!outcome || !count || !email) continue;
    try {
      if (outcome.kind === "listed") await requirePublicPage(outcome.url, request);
      const message = outcomeMessage(isLanguage(language) ? language : "en", outcome, {
        reference: submission.publicReference,
        submittedAt: submission.submittedAt,
      });
      await sendEmail({ kind: "festival-request", to: email, ...message }, id, request);
    } catch {
      result.failed += 1;
      continue;
    }
    await db.festivalSubmissionReply.update({ where: { id }, data: { email: null, sentAt: now } });
    result.delivered += 1;
  }
  return result;
}

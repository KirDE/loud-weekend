import { or } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { isPublicEdition } from "../catalog/season-attendance.ts";
import type { DatabaseReader } from "../database.ts";
import { sendEmail } from "../email-webhook.ts";
import { isLanguage } from "../language-preference.ts";
import { readSubmissionEditionLink } from "../submission-edition-link.ts";
import { submissionDigest } from "../submission-fingerprint.ts";
import { declineCause } from "./decision.ts";
import { outcomeMessage, type RequestOutcome } from "./outcome-message.ts";

const hour = 3_600_000;
const perTick = 10;
const requestTimeout = 10_000;
/** The form accepts this many requests, and as many reply addresses, in an hour. */
export const requestsPerHour = { all: 100, visitor: 5 };
/** A request without an outcome does not keep the address for longer. */
export const replyAddressDays = 90;

/** The reply address of the form. An empty field asks for no reply. */
export const replyAddress = z
  .union([z.literal("").transform(() => undefined), z.email().max(254)])
  .optional();

type Requester = { email: string; language: unknown; salt: string; submitterHash: string };
const addressDigest = ({ salt, email }: Requester) =>
  submissionDigest(`${salt}:${email.toLowerCase()}`);

/**
 * The hourly limits of the form for new addresses. An address that the request already has is free.
 * The caller holds the lock of the form, so the counts include every address accepted before.
 */
export async function repliesLimited(
  tx: DatabaseReader,
  submissionId: string | undefined,
  requester: Requester,
  since: Date,
) {
  const addressHash = addressDigest(requester);
  const { FestivalSubmissionReply } = tx.orm.public;
  const known = submissionId && FestivalSubmissionReply.where({ submissionId, addressHash });
  if (known && (await known.select("id").first())) return false;
  const recent = FestivalSubmissionReply.where((reply) => reply.requestedAt.gte(since));
  const { all } = await recent.aggregate((replies) => ({ all: replies.count() }));
  const { own } = await recent
    .where({ submitterHash: requester.submitterHash })
    .aggregate((replies) => ({ own: replies.count() }));
  return all >= requestsPerHour.all || own >= requestsPerHour.visitor;
}

/** One reply per request and address, also if the visitor sends the form again. */
export async function requestReply(tx: DatabaseReader, submissionId: string, requester: Requester) {
  const { email, language, submitterHash } = requester;
  await tx.orm.public.FestivalSubmissionReply.createAndCount(
    [
      {
        submissionId,
        addressHash: addressDigest(requester),
        submitterHash,
        email,
        language: isLanguage(language) ? language : "en",
      },
    ],
    { onConflict: "skip" },
  );
}

/** The request is open again, so an address that had its answer can get another one. */
export const forgetSentReply = (tx: DatabaseReader, submissionId: string, requester: Requester) =>
  tx.orm.public.FestivalSubmissionReply.where({
    submissionId,
    addressHash: addressDigest(requester),
  })
    .where((reply) => reply.sentAt.isNotNull())
    .deleteAndCount();

type Submission = { status: string; audit: { action: string; detail: unknown }[] };

/** The outcome of a request. Null: no decision yet, or its festival is not public yet. */
async function readOutcome(
  database: DatabaseReader,
  { status, audit }: Submission,
  appUrl: string,
): Promise<RequestOutcome | null> {
  if (status === "REJECTED") {
    const detail = audit.findLast(({ action }) => action === "REJECTED")?.detail;
    const cause = z.object({ cause: declineCause }).safeParse(detail).data?.cause ?? null;
    return { kind: "declined", cause };
  }
  const link = readSubmissionEditionLink(audit);
  if (status !== "APPROVED" || !link) return null;
  const edition = await database.orm.public.FestivalEdition.where({ id: link.editionId })
    .where(isPublicEdition)
    .select("year")
    .include("festival", (festival) => festival.select("slug", "name"))
    .first();
  if (!edition) return null;
  const { slug, name } = edition.festival!;
  // The address with the year still shows this edition when the next one becomes current.
  const path = `/festivals/${slug}/${edition.year}/`;
  return { kind: "listed", festival: name, year: edition.year, url: new URL(path, appUrl).href };
}

async function requirePublicPage(url: string, request: typeof fetch) {
  const page = await request(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(requestTimeout),
  });
  await page.body?.cancel();
  if (page.status !== 200) throw new Error(`The festival page returned ${page.status}`);
}

/**
 * Tell the requesters the outcome of their requests and forget their addresses. No reply starts
 * after `budgetMs`; one reply takes at most two request timeouts. The rest waits for the next tick.
 */
export async function sendRequestReplies(
  database: DatabaseReader,
  now = new Date(),
  request = fetch,
  budgetMs = 60_000,
) {
  const stopAt = performance.now() + budgetMs;
  const { FestivalSubmissionReply } = database.orm.public;
  const oldest = new Date(now.getTime() - replyAddressDays * 24 * hour);
  await FestivalSubmissionReply.where((reply) => reply.requestedAt.lt(oldest))
    .where((reply) => or(reply.email.isNotNull(), reply.submitterHash.isNotNull()))
    .updateAndCount({ email: null, submitterHash: null });
  const appUrl = process.env.APP_URL;
  const result = { delivered: 0, failed: 0 };
  if (!appUrl) return result;
  const due = await FestivalSubmissionReply.where((reply) => reply.email.isNotNull())
    .where((reply) => reply.nextAttemptAt.lte(now))
    .where((reply) => reply.submission.some((submission) => submission.status.neq("PENDING")))
    .include("submission", (submission) =>
      submission.include("audit", (audit) =>
        audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
      ),
    )
    .orderBy([(reply) => reply.nextAttemptAt.asc(), (reply) => reply.id.asc()])
    .limit(perTick)
    .all();
  for (const { id, email, language, attempts, nextAttemptAt, submission } of due) {
    if (performance.now() >= stopAt) break;
    const outcome = await readOutcome(database, submission!, appUrl);
    const delay = outcome ? Math.min(2 ** attempts * hour, 24 * hour) : hour;
    // The next attempt is set first, so a second run or a lost answer cannot send the mail twice at once.
    const count = await FestivalSubmissionReply.where({ id, nextAttemptAt })
      .where((reply) => reply.email.isNotNull())
      .updateAndCount({
        nextAttemptAt: new Date(now.getTime() + delay),
        attempts: outcome ? attempts + 1 : attempts,
      });
    if (!outcome || !count || !email) continue;
    try {
      if (outcome.kind === "listed") await requirePublicPage(outcome.url, request);
      const message = outcomeMessage(isLanguage(language) ? language : "en", outcome, {
        reference: submission!.publicReference,
        submittedAt: submission!.submittedAt,
      });
      await sendEmail({ kind: "festival-request", to: email, ...message }, id, request);
    } catch {
      result.failed += 1;
      continue;
    }
    await FestivalSubmissionReply.where({ id }).updateAll({ email: null, sentAt: now });
    result.delivered += 1;
  }
  return result;
}

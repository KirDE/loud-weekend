import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { readyToOpen, sameOfficialSite } from "../submission-edition-link.ts";
import {
  AGENT_EVIDENCE_MS,
  followOnStagedAction,
  includesWords,
  officialEvidenceUrl,
} from "../submission-follow-on-edition.ts";
import { readEditionAnnouncement } from "./next-edition-announcement.ts";
import type { Capture } from "./recipes/capture.ts";

/** The announced dates may differ by six weeks from the same days of the current edition. */
const MAX_SEASON_SHIFT_MS = 42 * 86_400_000;

/**
 * Prepare one review when the official page of a current edition announces the following edition. With `renew`
 * an open review gets the evidence of this page again before the review agent may no longer accept it.
 */
export async function prepareFollowOnEdition(
  db: PrismaClient,
  { sourceId, editionYear }: { sourceId: string; editionYear: number },
  { url, format, body, observedAt }: Pick<Capture, "url" | "format" | "body" | "observedAt">,
  { renew = false } = {},
) {
  const year = editionYear + 1;
  // Few pages name the next year. The others need neither a query nor a second parse.
  if (format !== "html" || !body.includes(String(year))) return;
  const source = await db.festivalSource.findUnique({
    where: { id: sourceId },
    select: {
      edition: { select: { year: true, recordState: true, startDate: true, endDate: true } },
      festival: {
        select: {
          id: true,
          slug: true,
          name: true,
          officialUrl: true,
          editions: { select: { year: true, recordState: true } },
        },
      },
    },
  });
  const { edition, festival } = source ?? {};
  if (
    !festival ||
    edition?.recordState !== "CURRENT" ||
    edition.year !== editionYear ||
    !officialEvidenceUrl.safeParse(url).success ||
    !sameOfficialSite(url, festival.officialUrl)
  )
    return;
  const checkedAt = new Date(observedAt);
  const next = festival.editions.find((item) => item.year === year);
  // An accepted announcement waits as a tracked edition until the current one is over.
  if (next && !readyToOpen(next, edition, checkedAt)) return;
  const announcement = readEditionAnnouncement(body, year, (text) =>
    includesWords(text, festival.name),
  );
  if (!announcement) return;
  const { startDate, endDate, excerpt } = announcement;
  const sameDay = edition.startDate && new Date(edition.startDate).setUTCFullYear(year);
  if (sameDay && Math.abs(Date.parse(startDate) - sameDay) > MAX_SEASON_SHIFT_MS) return;

  const identity = ["follow-on", festival.id, year, startDate, endDate, next ? "open" : "announce"];
  // A repeated announcement finds its earlier review, also after a rejection.
  const fingerprint = createHash("sha256").update(identity.join("|")).digest("hex");
  const detail = { slug: festival.slug, evidenceUrl: url, excerpt };
  return db.$transaction(async (tx) => {
    const [submission] = await tx.festivalSubmission.createManyAndReturn({
      data: {
        publicReference: randomBytes(18).toString("base64url"),
        fingerprint,
        name: festival.name,
        editionYear: year,
        officialUrl: url,
        notes: excerpt,
        submitterHash: "importer",
      },
      skipDuplicates: true,
      select: { id: true },
    });
    const staged = { action: followOnStagedAction, createdAt: checkedAt, detail };
    if (submission)
      await tx.festivalSubmissionAudit.createMany({
        data: [
          { action: "SUBMITTED", createdAt: checkedAt, detail: { source: "importer", sourceId } },
          staged,
        ].map((entry) => ({ ...entry, submissionId: submission.id })),
      });
    const read = () =>
      tx.festivalSubmission.findUniqueOrThrow({
        where: { fingerprint },
        include: { audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
      });
    const review = await read();
    const last = review.audit.findLast(({ action }) => action === followOnStagedAction);
    if (
      !renew ||
      review.status === "REJECTED" ||
      (last && checkedAt.valueOf() - last.createdAt.valueOf() < AGENT_EVIDENCE_MS / 2)
    )
      return review;
    await tx.festivalSubmissionAudit.create({ data: { ...staged, submissionId: review.id } });
    return read();
  });
}

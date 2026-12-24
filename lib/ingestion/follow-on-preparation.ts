import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { readyToOpen, sameOfficialSite } from "../submission-edition-link.ts";
import {
  followOnStagedAction,
  includesWords,
  officialEvidenceUrl,
} from "../submission-follow-on-edition.ts";
import { readEditionAnnouncement } from "./next-edition-announcement.ts";
import type { Capture } from "./recipes/capture.ts";

/** The announced dates may differ by six weeks from the same days of the current edition. */
const MAX_SEASON_SHIFT_MS = 42 * 86_400_000;

/** Prepare one review when the official page of a current edition announces the following edition. */
export async function prepareFollowOnEdition(
  db: PrismaClient,
  { sourceId, editionYear }: { sourceId: string; editionYear: number },
  { url, format, body, observedAt }: Capture,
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
  await db.$transaction(async (tx) => {
    const [submission] = await tx.festivalSubmission.createManyAndReturn({
      data: {
        publicReference: randomBytes(18).toString("base64url"),
        // A repeated announcement finds its earlier review, also after a rejection.
        fingerprint: createHash("sha256").update(identity.join("|")).digest("hex"),
        name: festival.name,
        editionYear: year,
        officialUrl: url,
        notes: excerpt,
        submitterHash: "importer",
      },
      skipDuplicates: true,
      select: { id: true },
    });
    if (!submission) return;
    const entry = { submissionId: submission.id, createdAt: checkedAt };
    await tx.festivalSubmissionAudit.createMany({
      data: [
        { ...entry, action: "SUBMITTED", detail: { source: "importer", sourceId } },
        {
          ...entry,
          action: followOnStagedAction,
          detail: { slug: festival.slug, evidenceUrl: url, excerpt },
        },
      ],
    });
  });
}

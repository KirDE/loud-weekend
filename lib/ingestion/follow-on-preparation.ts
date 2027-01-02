import { createHash, randomBytes } from "node:crypto";
import type { Database } from "../database.ts";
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

/** Few pages name the next year. The others need neither a query nor a second parse. */
export const namesNextYear = ({ format, body }: Pick<Capture, "format" | "body">, year: number) =>
  format === "html" && body.includes(String(year + 1));

/**
 * Prepare one review when the official page of a current edition announces the following edition. With `renew`
 * an open review gets the evidence of this page again before the review agent may no longer accept it.
 */
export async function prepareFollowOnEdition(
  database: Database,
  { sourceId, editionYear }: { sourceId: string; editionYear: number },
  { url, body, observedAt }: Pick<Capture, "url" | "body" | "observedAt">,
  { renew = false } = {},
) {
  const year = editionYear + 1;
  const source = await database.orm.public.FestivalSource.where({ id: sourceId })
    .select("id")
    .include("edition", (edition) => edition.select("year", "recordState", "startDate", "endDate"))
    .include("festival", (festival) =>
      festival
        .select("id", "slug", "name", "officialUrl")
        .include("editions", (editions) => editions.select("year", "recordState")),
    )
    .first();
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
  return database.transaction(async (tx) => {
    const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
    const [submission] = await FestivalSubmission.select("id").createAll(
      [
        {
          publicReference: randomBytes(18).toString("base64url"),
          fingerprint,
          name: festival.name,
          editionYear: year,
          officialUrl: url,
          notes: excerpt,
          submitterHash: "importer",
        },
      ],
      { onConflict: "skip" },
    );
    const staged = { action: followOnStagedAction, createdAt: checkedAt, detail };
    if (submission)
      await FestivalSubmissionAudit.createAll(
        [
          { action: "SUBMITTED", createdAt: checkedAt, detail: { source: "importer", sourceId } },
          staged,
        ].map((entry) => ({ ...entry, submissionId: submission.id })),
      );
    const read = () =>
      FestivalSubmission.where({ fingerprint })
        .include("audit", (audit) =>
          audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
        )
        .firstOrThrow();
    const review = await read();
    const last = review.audit.findLast(({ action }) => action === followOnStagedAction);
    if (
      !renew ||
      review.status === "REJECTED" ||
      (last && checkedAt.valueOf() - last.createdAt.valueOf() < AGENT_EVIDENCE_MS / 2)
    )
      return review;
    await FestivalSubmissionAudit.create({ ...staged, submissionId: review.id });
    return read();
  });
}

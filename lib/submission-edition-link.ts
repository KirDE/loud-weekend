import type { Database, DatabaseReader } from "./database.ts";
import { isOnOfficialSite } from "./official-site.ts";

export const submissionEditionLinked = "EDITION_LINKED";
export type SubmissionEditionLink = { editionId: string; slug: string; year: number };

export function readSubmissionEditionLink(
  audit: { action: string; detail: unknown }[],
): SubmissionEditionLink | null {
  const detail = audit.find((item) => item.action === submissionEditionLinked)?.detail;
  if (
    !detail ||
    typeof detail !== "object" ||
    !("editionId" in detail) ||
    !("slug" in detail) ||
    !("year" in detail) ||
    typeof detail.editionId !== "string" ||
    typeof detail.slug !== "string" ||
    !Number.isInteger(detail.year)
  )
    return null;
  return { editionId: detail.editionId, slug: detail.slug, year: detail.year as number };
}

export function sameOfficialSite(submitted: string, canonical: string) {
  return isOnOfficialSite(submitted, canonical, {
    httpPage: true,
    httpOfficial: true,
    withinOfficialPath: true,
  });
}

type Edition = { year: number; recordState: string; endDate: Date | string | null };

/** The last day still counts. An edition without dates is over when its year has ended. */
export function editionOver({ year, endDate }: Omit<Edition, "recordState">, now: Date) {
  const lastDay = new Date(endDate ?? Date.UTC(year, 11, 31));
  return lastDay.toISOString().slice(0, 10) < now.toISOString().slice(0, 10);
}

/** A tracked edition waits until the current one is over. Then a reviewed announcement can open it. */
export const readyToOpen = (
  tracked: Omit<Edition, "endDate">,
  current: Omit<Edition, "recordState">,
  now: Date,
) => tracked.recordState === "TRACKING" && tracked.year > current.year && editionOver(current, now);

/** The submission with its audit in order. A second review of it waits until this transaction ends. */
export async function lockSubmission(tx: DatabaseReader, reference: string) {
  const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
  const submission = await FestivalSubmission.where({ publicReference: reference })
    .forUpdate()
    .first();
  if (!submission) return null;
  const audit = await FestivalSubmissionAudit.where({ submissionId: submission.id })
    .orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()])
    .all();
  return { ...submission, audit };
}

export async function linkSubmissionEdition(
  database: Database,
  reference: string,
  slug: string,
  reviewerId: string,
  now = new Date(),
) {
  return database.transaction(async (tx) => {
    const submission = await lockSubmission(tx, reference);
    if (submission?.status !== "APPROVED") return null;
    const existing = readSubmissionEditionLink(submission.audit);
    if (existing) return existing.slug === slug ? existing : null;

    const edition = await tx.orm.public.FestivalEdition.where({ year: submission.editionYear })
      .where((row) => row.festival.some({ slug }))
      .select("id", "year", "recordState")
      .include("festival", (festival) =>
        festival
          .select("officialUrl")
          .include("editions", (editions) =>
            editions.where({ recordState: "CURRENT" }).select("year", "endDate"),
          ),
      )
      .first();
    const festival = edition?.festival;
    if (
      !festival ||
      !sameOfficialSite(submission.officialUrl, festival.officialUrl) ||
      // A link closes the submission and would leave the finished edition current.
      festival.editions.some((current) => readyToOpen(edition, current, now))
    )
      return null;
    const link: SubmissionEditionLink = { editionId: edition.id, slug, year: edition.year };
    await tx.orm.public.FestivalSubmissionAudit.create({
      submissionId: submission.id,
      actorId: reviewerId,
      action: submissionEditionLinked,
      detail: link,
    });
    return link;
  });
}

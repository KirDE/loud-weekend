import type { PrismaClient } from "@prisma/client";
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

type Edition = { year: number; recordState: string; endDate: Date | null };

/** The last day still counts. An edition without dates is over when its year has ended. */
export function editionOver({ year, endDate }: Omit<Edition, "recordState">, now: Date) {
  const lastDay = endDate ?? new Date(Date.UTC(year, 11, 31));
  return lastDay.toISOString().slice(0, 10) < now.toISOString().slice(0, 10);
}

/** A tracked edition waits until the current one is over. Then a reviewed announcement can open it. */
export const readyToOpen = (
  tracked: Omit<Edition, "endDate">,
  current: Omit<Edition, "recordState">,
  now: Date,
) => tracked.recordState === "TRACKING" && tracked.year > current.year && editionOver(current, now);

export async function linkSubmissionEdition(
  database: PrismaClient,
  reference: string,
  slug: string,
  reviewerId: string,
  now = new Date(),
) {
  return database.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "FestivalSubmission" WHERE "publicReference" = ${reference} FOR UPDATE
    `;
    if (!locked[0]) return null;
    const submission = await tx.festivalSubmission.findUniqueOrThrow({
      where: { id: locked[0].id },
      include: {
        audit: {
          where: { action: submissionEditionLinked },
          select: { action: true, detail: true },
        },
      },
    });
    if (submission.status !== "APPROVED") return null;
    const existing = readSubmissionEditionLink(submission.audit);
    if (existing) return existing.slug === slug ? existing : null;

    const edition = await tx.festivalEdition.findFirst({
      where: { festival: { slug }, year: submission.editionYear },
      select: {
        id: true,
        year: true,
        recordState: true,
        festival: {
          select: {
            officialUrl: true,
            slug: true,
            editions: {
              where: { recordState: "CURRENT" },
              select: { year: true, endDate: true },
            },
          },
        },
      },
    });
    if (
      !edition ||
      !sameOfficialSite(submission.officialUrl, edition.festival.officialUrl) ||
      // A link closes the submission and would leave the finished edition current.
      edition.festival.editions.some((current) => readyToOpen(edition, current, now))
    )
      return null;
    const link: SubmissionEditionLink = {
      editionId: edition.id,
      slug: edition.festival.slug,
      year: edition.year,
    };
    await tx.festivalSubmissionAudit.create({
      data: {
        submissionId: submission.id,
        actorId: reviewerId,
        action: submissionEditionLinked,
        detail: link,
      },
    });
    return link;
  });
}

import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { AdminRequestError } from "./admin-request-error.ts";
import { OPERATOR_ID } from "./admin-operator-identity.ts";
import {
  editionOver,
  readSubmissionEditionLink,
  readyToOpen,
  sameOfficialSite,
  submissionEditionLinked,
} from "./submission-edition-link.ts";

export const followOnStagedAction = "FOLLOW_ON_EDITION_STAGED";
const slugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,179}$/);
export const officialEvidenceUrl = z
  .string()
  .trim()
  .max(500)
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash
    );
  });
const reviewedEvidence = z.object({
  slug: slugSchema,
  evidenceUrl: officialEvidenceUrl,
  excerpt: z.string().trim().min(8).max(500),
});
export const followOnAction = z.discriminatedUnion("action", [
  reviewedEvidence.extend({ action: z.literal("stage") }).strict(),
  z.object({ action: z.literal("publish"), draftId: z.string().min(1).max(60) }).strict(),
]);
type Action = z.infer<typeof followOnAction>;

export const normalizeEvidenceWords = (value: string) =>
  value
    .normalize("NFKC")
    .toLocaleLowerCase("en")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export const includesWords = (text: string, words: string) =>
  ` ${normalizeEvidenceWords(text)} `.includes(` ${normalizeEvidenceWords(words)} `);

/** The review agent accepts only evidence of this age. */
export const AGENT_EVIDENCE_MS = 7 * 86_400_000;

export function readFollowOnDraft(
  audit: { action: string; detail: unknown; id: string; createdAt: Date }[],
) {
  const latest = audit.findLast((item) => item.action === followOnStagedAction);
  const evidence = reviewedEvidence.safeParse(latest?.detail);
  return latest && evidence.success
    ? { id: latest.id, checkedAt: latest.createdAt.toISOString(), ...evidence.data }
    : null;
}

export async function reviewFollowOnEdition(
  db: PrismaClient,
  reference: string,
  action: Action,
  actorId: string,
  now = new Date(),
) {
  // Heavy modules that the admin page does not need. They load before the transaction, whose time is limited.
  const { openNextEdition } = await import("./ingestion/recipes/edition-change.ts");
  return db.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "FestivalSubmission" WHERE "publicReference" = ${reference} FOR UPDATE
    `;
    if (!locked) return null;
    const submission = await tx.festivalSubmission.findUniqueOrThrow({
      where: { id: locked.id },
      include: { audit: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] } },
    });
    if (submission.status !== "APPROVED") return null;
    const linked = readSubmissionEditionLink(submission.audit);
    const draft = readFollowOnDraft(submission.audit);
    if (linked) {
      const publication = submission.audit.find(
        (item) => item.action === submissionEditionLinked,
      )?.detail;
      return action.action === "publish" &&
        publication &&
        typeof publication === "object" &&
        "followOnDraftId" in publication &&
        publication.followOnDraftId === action.draftId
        ? { state: "linked" as const, link: linked }
        : null;
    }

    const evidence = action.action === "stage" ? action : draft;
    if (!evidence || (action.action === "publish" && draft?.id !== action.draftId)) return null;
    const { slug, evidenceUrl, excerpt } = evidence;
    const [festival] = await tx.$queryRaw<{ id: string; name: string; officialUrl: string }[]>`
      SELECT "id", "name", "officialUrl" FROM "Festival" WHERE "slug" = ${slug} FOR UPDATE
    `;
    if (
      !festival ||
      !sameOfficialSite(submission.officialUrl, festival.officialUrl) ||
      !sameOfficialSite(evidenceUrl, festival.officialUrl) ||
      !includesWords(excerpt, String(submission.editionYear)) ||
      !includesWords(excerpt, festival.name)
    )
      return null;

    const current = await tx.festivalEdition.findFirst({
      where: { festivalId: festival.id, recordState: "CURRENT" },
      orderBy: { year: "desc" },
      select: { id: true, year: true, startDate: true, endDate: true },
    });
    if (!current || submission.editionYear <= current.year) return null;
    const exists = await tx.festivalEdition.findUnique({
      where: { festivalId_year: { festivalId: festival.id, year: submission.editionYear } },
      select: { id: true, year: true, recordState: true },
    });
    if (action.action === "stage" && exists && !readyToOpen(exists, current, now)) return null;

    if (action.action === "stage") {
      if (draft?.slug === slug && draft.evidenceUrl === evidenceUrl && draft.excerpt === excerpt) {
        return { state: "staged" as const, draft };
      }
      const detail = { slug, evidenceUrl, excerpt };
      const entry = await tx.festivalSubmissionAudit.create({
        data: { submissionId: submission.id, actorId, action: followOnStagedAction, detail },
        select: { id: true, createdAt: true },
      });
      return {
        state: "staged" as const,
        draft: { id: entry.id, checkedAt: entry.createdAt.toISOString(), ...detail },
      };
    }

    // A different submission might have already created this edition. Reuse
    // the row instead of writing a second edition or refreshing its evidence.
    if (!draft) return null;
    const checkedAt = new Date(draft.checkedAt);
    // docs/ingestion-persistence.md explains which cases the review agent may accept.
    if (
      actorId === OPERATOR_ID &&
      (submission.audit.find(({ id }) => id === draft.id)?.actorId ||
        submission.editionYear !== current.year + 1 ||
        !current.startDate ||
        !current.endDate ||
        now.valueOf() - checkedAt.valueOf() > AGENT_EVIDENCE_MS)
    )
      throw new AdminRequestError("forbidden", "A person must review this edition");
    const edition =
      exists ??
      (await tx.festivalEdition.create({
        data: {
          festivalId: festival.id,
          year: submission.editionYear,
          recordState: "TRACKING",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: checkedAt,
          provenance: {
            create: {
              field: "edition",
              url: evidenceUrl,
              checkedAt,
              note: "Official edition announcement reviewed.",
            },
          },
        },
        select: { id: true },
      }));
    const link = { editionId: edition.id, slug, year: submission.editionYear };
    let archived;
    if (editionOver(current, now)) {
      const actor = await tx.user.findUnique({ where: { id: actorId }, select: { role: true } });
      if (actor?.role !== "ADMIN")
        throw new AdminRequestError("forbidden", "Only an administrator can replace an edition");
      const change = { slug, finishedId: current.id, nextId: edition.id, year: link.year };
      const sources = await openNextEdition(tx, { ...change, actorId, now });
      archived = { archivedEditionId: current.id, sources };
    }
    await tx.festivalSubmissionAudit.create({
      data: {
        submissionId: submission.id,
        actorId,
        action: submissionEditionLinked,
        detail: {
          ...link,
          followOnDraftId: action.draftId,
          createdEdition: !exists,
          ...archived,
        },
      },
    });
    return { state: "linked" as const, link };
  });
}

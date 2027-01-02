import type { Database } from "./database.ts";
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
  database: Database,
  reference: string,
  action: Action,
  actorId: string,
  now = new Date(),
) {
  // Heavy modules that the admin page does not need. They load before the transaction, whose time is limited.
  const { openNextEdition } = await import("./ingestion/recipes/edition-change.ts");
  return database.transaction(async (tx) => {
    const { EditionProvenance, Festival, FestivalEdition } = tx.orm.public;
    const { FestivalSubmission, FestivalSubmissionAudit, User } = tx.orm.public;
    const locked = await FestivalSubmission.where({ publicReference: reference })
      .select("id")
      .forUpdate()
      .first();
    if (!locked) return null;
    const submission = await FestivalSubmission.where({ id: locked.id })
      .include("audit", (audit) =>
        audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
      )
      .firstOrThrow();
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
    const festival = await Festival.where({ slug })
      .select("id", "name", "officialUrl")
      .forUpdate()
      .first();
    if (
      !festival ||
      !sameOfficialSite(submission.officialUrl, festival.officialUrl) ||
      !sameOfficialSite(evidenceUrl, festival.officialUrl) ||
      !includesWords(excerpt, String(submission.editionYear)) ||
      !includesWords(excerpt, festival.name)
    )
      return null;

    const current = await FestivalEdition.where({ festivalId: festival.id, recordState: "CURRENT" })
      .orderBy((row) => row.year.desc())
      .select("id", "year", "startDate", "endDate")
      .first();
    if (!current || submission.editionYear <= current.year) return null;
    const exists = await FestivalEdition.where({
      festivalId: festival.id,
      year: submission.editionYear,
    })
      .select("id", "year", "recordState")
      .first();
    if (action.action === "stage" && exists && !readyToOpen(exists, current, now)) return null;

    if (action.action === "stage") {
      if (draft?.slug === slug && draft.evidenceUrl === evidenceUrl && draft.excerpt === excerpt) {
        return { state: "staged" as const, draft };
      }
      const detail = { slug, evidenceUrl, excerpt };
      const entry = await FestivalSubmissionAudit.select("id", "createdAt").create({
        submissionId: submission.id,
        actorId,
        action: followOnStagedAction,
        detail,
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
      (await FestivalEdition.select("id").create({
        festivalId: festival.id,
        year: submission.editionYear,
        recordState: "TRACKING",
        status: "TBA",
        ticketStatus: "UNKNOWN",
        completeness: "TBA",
        sourceUpdatedAt: checkedAt,
      }));
    if (!exists)
      await EditionProvenance.create({
        editionId: edition.id,
        field: "edition",
        url: evidenceUrl,
        checkedAt,
        note: "Official edition announcement reviewed.",
      });
    const link = { editionId: edition.id, slug, year: submission.editionYear };
    let archived;
    if (editionOver(current, now)) {
      const actor = await User.where({ id: actorId }).select("role").first();
      if (actor?.role !== "ADMIN")
        throw new AdminRequestError("forbidden", "Only an administrator can replace an edition");
      const change = { slug, finishedId: current.id, nextId: edition.id, year: link.year };
      const sources = await openNextEdition(tx, { ...change, actorId, now });
      archived = { archivedEditionId: current.id, sources };
    }
    await FestivalSubmissionAudit.create({
      submissionId: submission.id,
      actorId,
      action: submissionEditionLinked,
      detail: {
        ...link,
        followOnDraftId: action.draftId,
        createdEdition: !exists,
        ...archived,
      },
    });
    return { state: "linked" as const, link };
  });
}

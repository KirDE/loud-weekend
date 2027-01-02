import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { or } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { isHiddenEdition } from "../catalog/new-edition.ts";
import { isPublicEdition } from "../catalog/season-attendance.ts";
import type { Database, DatabaseReader } from "../database.ts";
import {
  lockSubmission,
  readSubmissionEditionLink,
  readyToOpen,
  submissionEditionLinked,
} from "../submission-edition-link.ts";
import { officialEvidenceUrl } from "../submission-follow-on-edition.ts";
import {
  lockNewFestivals,
  readCatalogueFestivals,
  sameFestival,
} from "../submission-new-festival.ts";
import { readOpenRequests } from "./open-requests.ts";

/** Why a request is declined. The requester reads a fixed sentence, never the words of the reviewer. */
export const declineCause = z.enum([
  "noFestival",
  "noOfficialSource",
  "editionNotAnnounced",
  "editionOver",
  "cancelled",
  "outOfScope",
]);

const festivalSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,179}$/);
const reason = z.string().trim().min(8).max(500);
export const requestDecision = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("accept"),
    reason,
    evidenceUrl: officialEvidenceUrl,
    /** The festival of the catalogue that the visitor means. Without it the festival is still to be added. */
    slug: festivalSlug.optional(),
  }),
  z.strictObject({
    /** Not a decision yet: read the announcement of the next edition of a known festival. */
    decision: z.literal("prepareEdition"),
    slug: festivalSlug,
    evidenceUrl: officialEvidenceUrl,
  }),
  z.strictObject({
    decision: z.literal("decline"),
    cause: declineCause,
    reason,
    evidenceUrl: officialEvidenceUrl.optional(),
  }),
]);
type Decision = Exclude<z.infer<typeof requestDecision>, { decision: "prepareEdition" }>;

/** What the visitor sent, and the festivals of the catalogue that can be meant. */
export async function readFestivalRequest(database: Database, reference: string) {
  const { FestivalEdition, FestivalSubmission } = database.orm.public;
  const request = await FestivalSubmission.where({ publicReference: reference })
    .include("audit", (audit) =>
      audit.orderBy([(entry) => entry.createdAt.asc(), (entry) => entry.id.asc()]),
    )
    .first();
  if (!request) return null;
  const { name, editionYear, officialUrl, notes, submittedAt } = request;
  const catalogue = await database.transaction(readCatalogueFestivals);
  const same = catalogue.filter(sameFestival([name], officialUrl));
  const editions = await FestivalEdition.where((row) => row.festivalId.in(same.map(({ id }) => id)))
    .where(isPublicEdition)
    .orderBy((row) => row.year.asc())
    .select("festivalId", "year")
    .all();
  const [open] = await readOpenRequests(database, { reference });
  return {
    reference,
    status: request.status,
    waitsFor: open?.step ?? null,
    /** Written by a visitor. */
    untrusted: { name, editionYear, officialUrl, notes },
    submittedAt,
    link: readSubmissionEditionLink(request.audit),
    sameFestivals: same.map((festival) => ({
      slug: festival.slug,
      name: festival.name,
      officialUrl: festival.officialUrl,
      publicYears: editions
        .filter((item) => item.festivalId === festival.id)
        .map(({ year }) => year),
    })),
  };
}

/** Link the request to an edition of the catalogue, also if the visitor gave another address. */
async function findEdition(tx: DatabaseReader, slug: string, year: number, now: Date) {
  const edition = await tx.orm.public.FestivalEdition.where({ year })
    .where((row) => row.festival.some({ slug }))
    .where((row) => or(isPublicEdition(row), isHiddenEdition(row)))
    .select("id", "year", "recordState")
    .include("festival", (festival) =>
      festival
        .select("id")
        .include("editions", (editions) =>
          editions.where({ recordState: "CURRENT" }).select("year", "endDate"),
        ),
    )
    .first();
  if (!edition) return { refused: "editionMissing" as const };
  // A link would close the request and leave the finished edition current.
  if (edition.festival!.editions.some((current) => readyToOpen(edition, current, now)))
    return { refused: "followOnReady" as const };
  return { link: { editionId: edition.id, slug, year } };
}

/** Store the decision of the agent or an administrator together with its reason and evidence. */
export async function decideFestivalRequest(
  database: Database,
  reference: string,
  decision: Decision,
  actorId: string,
  now = new Date(),
) {
  const refuse = (cause: string) => ({ status: "refused" as const, reason: cause });
  return database.transaction(async (tx) => {
    const request = await lockSubmission(tx, reference);
    if (!request) return null;
    const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
    const linked = readSubmissionEditionLink(request.audit);
    const record = (action: string, detail: JsonValue) =>
      FestivalSubmissionAudit.create({ submissionId: request.id, actorId, action, detail });
    const decided = async (status: "APPROVED" | "REJECTED", detail: JsonValue) => {
      await FestivalSubmission.where({ id: request.id }).updateAll({
        status,
        reviewedAt: now,
        reviewedById: actorId,
        reviewNote: decision.reason,
      });
      await record(status, detail);
    };

    if (decision.decision === "decline") {
      if (request.status === "REJECTED") return { status: "unchanged" as const };
      if (linked) return refuse("alreadyLinked");
      const { decision: _decision, ...detail } = decision;
      await decided("REJECTED", detail);
      return { status: "completed" as const };
    }

    if (request.status === "REJECTED") return refuse("alreadyDeclined");
    const { slug, reason: why, evidenceUrl } = decision;
    const evidence = { reason: why, evidenceUrl };
    if (linked && slug && linked.slug !== slug) return refuse("alreadyLinked");
    let link;
    if (slug && !linked) {
      // The onboarding of the same festival can create its edition right now.
      await lockNewFestivals(tx);
      const found = await findEdition(tx, slug, request.editionYear, now);
      if (found.refused) return refuse(found.refused);
      link = found.link;
    }
    if (request.status === "PENDING") await decided("APPROVED", evidence);
    else if (!link) return { status: "unchanged" as const };
    if (link) await record(submissionEditionLinked, { ...link, ...evidence });
    return { status: "completed" as const };
  });
}

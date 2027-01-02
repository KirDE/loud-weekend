import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { proposalReviewerAllowed } from "../admin-policy.ts";
import { AdminRequestError } from "../admin-request-error.ts";
import type { DatabaseReader } from "../database.ts";
import { TICKET_OFFER_MAX_AGE_MS } from "../domain/ticket-offer-proposal.ts";
import { ticketOfferProposalSchema as schema } from "../domain/ticket-offer-review.ts";
import { isStoredObservation } from "./stored-observation.ts";

export const ticketOffersDigest = (value: z.infer<typeof schema>) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Current editions that hold stored ticket-offer observations. */
export function listTicketOfferReviewEditions(db: PrismaClient) {
  return db.festivalEdition.findMany({
    where: { recordState: "CURRENT", ticketOfferProposals: { some: {} } },
    select: { id: true, year: true },
    orderBy: { year: "desc" },
  });
}

/** Reviewer readback only; not a canonical public inventory reader. Never falls
 * back to older data when the latest stored snapshot fails proof validation. */
export async function readPendingTicketOffers(db: PrismaClient, editionId: string) {
  const row = await db.ticketOfferProposalSnapshot.findFirst({
    where: { editionId },
    orderBy: { observedAt: "desc" },
    include: { edition: { include: { festival: true } } },
  });
  if (!row) return null;
  const proposal = validateSnapshot(row);
  const decision = await db.ticketOfferReviewDecision.findUnique({ where: { snapshotId: row.id } });
  if (
    decision &&
    (decision.contentHash !== row.contentHash || !["approve", "reject"].includes(decision.decision))
  ) {
    throw new Error("Persisted tier decision proof mismatch");
  }
  return {
    id: row.id,
    contentHash: row.contentHash,
    reviewState: decision ? (decision.decision === "approve" ? "approved" : "rejected") : "pending",
    proposal,
  };
}

function validateSnapshot(row: {
  proposal: unknown;
  sourceUrl: string;
  observedAt: Date;
  contentHash: string;
  edition: {
    year: number;
    recordState: string;
    festival: { slug: string; officialUrl: string | null };
  };
}) {
  const value = schema.parse(row.proposal);
  const target = row.edition.festival;
  if (
    target.slug !== value.festivalSlug ||
    value.sourceUrl !== row.sourceUrl ||
    row.edition.recordState !== "CURRENT" ||
    row.edition.year !== value.editionYear ||
    !isStoredObservation(row.observedAt, value.observedAt) ||
    ticketOffersDigest(value) !== row.contentHash
  ) {
    throw new Error("Persisted tier proposal proof mismatch");
  }
  return value;
}

/** Internal service boundary only. The HTTP caller MUST supply a
 * session-derived actorId after origin/auth checks, never a request-body actor.
 * Rechecks persisted role + the existing administrator email allowlist.
 */
export async function decideTicketOffers(
  db: PrismaClient,
  input: {
    snapshotId: string;
    expectedContentHash: string;
    decision: "approve" | "reject";
    actorId: string;
  },
) {
  if (!["approve", "reject"].includes(input.decision)) throw new Error("Invalid tier decision");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${input.actorId} FOR SHARE`;
    const actor = await tx.user.findUnique({ where: { id: input.actorId } });
    if (!proposalReviewerAllowed(actor)) {
      throw new AdminRequestError("concurrent_change", "Authorized tier reviewer required");
    }
    const initial = await tx.ticketOfferProposalSnapshot.findUniqueOrThrow({
      where: { id: input.snapshotId },
    });
    await tx.$queryRaw`SELECT "id" FROM "FestivalEdition" WHERE "id" = ${initial.editionId} FOR UPDATE`;
    const row = await tx.ticketOfferProposalSnapshot.findUniqueOrThrow({
      where: { id: input.snapshotId },
      include: { edition: { include: { festival: true } } },
    });
    const proposal = validateSnapshot(row);
    if (row.contentHash !== input.expectedContentHash)
      throw new AdminRequestError("revision_conflict", "Tier review revision conflict");
    const prior = await tx.ticketOfferReviewDecision.findUnique({ where: { snapshotId: row.id } });
    if (prior) {
      if (
        prior.contentHash === row.contentHash &&
        prior.decision === input.decision &&
        prior.actorId === actor.id
      )
        return prior;
      throw new AdminRequestError("already_decided", "Tier snapshot already decided");
    }
    const latest = await tx.ticketOfferProposalSnapshot.findFirstOrThrow({
      where: { editionId: row.editionId },
      orderBy: { observedAt: "desc" },
    });
    if (latest.id !== row.id)
      throw new AdminRequestError("revision_conflict", "Superseded tier proposal");
    const age = Date.now() - Date.parse(proposal.observedAt);
    if (age < -60_000 || age > 86_400_000)
      throw new AdminRequestError("revision_conflict", "Expired tier proposal");
    const result = await tx.ticketOfferReviewDecision.create({
      data: {
        snapshotId: row.id,
        contentHash: row.contentHash,
        decision: input.decision,
        actorId: actor.id,
      },
    });
    await tx.adminAuditEntry.create({
      data: {
        actorId: actor.id,
        actorLabel: actor.id,
        action: input.decision === "approve" ? "TICKET_OFFERS_APPROVED" : "TICKET_OFFERS_REJECTED",
        resourceKind: "FESTIVAL",
        resourceKey: proposal.festivalSlug,
        target: row.id,
        evidence: {
          contentHash: row.contentHash,
          sourceUrl: row.sourceUrl,
          observedAt: proposal.observedAt,
        },
        metadata: { decisionId: result.id, editionId: row.editionId },
      },
    });
    return result;
  });
}

/** The last approval of an edition at any age. A renewal compares with it, a page must not show it. */
export async function approvedTicketOffers(tx: Prisma.TransactionClient, editionId: string) {
  const row = await tx.ticketOfferProposalSnapshot.findFirst({
    where: { editionId, decision: { is: { decision: "approve" } } },
    orderBy: { observedAt: "desc" },
    include: { decision: true, edition: { include: { festival: true } } },
  });
  if (!row?.decision) return null;
  const { actorId, createdAt, contentHash } = row.decision;
  if (contentHash !== row.contentHash) throw new Error("Persisted tier decision proof mismatch");
  return { proposal: validateSnapshot(row), approval: { actorId, createdAt } };
}

/** Load the latest approved proposal only for the requested current editions.
 * New pending or rejected observations cannot replace an approval. A corrupt proof
 * throws; an expired approval is not current inventory. Nothing is published. */
export async function readApprovedTicketOffers(tx: DatabaseReader, editionIds: string[]) {
  if (!editionIds.length) return [];
  const since = new Date(Date.now() - TICKET_OFFER_MAX_AGE_MS);
  const rows = await tx.orm.public.TicketOfferProposalSnapshot.where((row) =>
    and(
      row.editionId.in(editionIds),
      row.edition.some({ recordState: "CURRENT" }),
      row.observedAt.gte(since),
      row.decision.some({ decision: "approve" }),
    ),
  )
    .orderBy([(row) => row.editionId.asc(), (row) => row.observedAt.desc()])
    .distinctOn("editionId")
    .include("decision")
    .include("edition", (edition) => edition.include("festival"))
    .all();
  return rows.flatMap((row) => {
    const approved = projectApprovedOffer({ ...row, edition: row.edition! });
    return approved ? [{ editionId: row.editionId, proposal: approved.proposal }] : [];
  });
}

function projectApprovedOffer(
  row: Parameters<typeof validateSnapshot>[0] & {
    id: string;
    decision: { contentHash: string; createdAt: Date } | null;
  },
) {
  const proposal = validateSnapshot(row);
  if (!row.decision || row.decision.contentHash !== row.contentHash)
    throw new Error("Persisted tier decision proof mismatch");
  const age = Date.now() - Date.parse(proposal.observedAt);
  if (age < -60_000 || age > TICKET_OFFER_MAX_AGE_MS) return null;
  return { id: row.id, approvedAt: row.decision.createdAt.toISOString(), proposal };
}

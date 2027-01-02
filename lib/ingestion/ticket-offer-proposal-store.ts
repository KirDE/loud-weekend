import { createHash } from "node:crypto";
import { and } from "@prisma/orm-postgres/orm-client";
import { z } from "zod";
import { proposalReviewerAllowed } from "../admin-policy.ts";
import { AdminRequestError } from "../admin-request-error.ts";
import type { Database, DatabaseReader } from "../database.ts";
import { TICKET_OFFER_MAX_AGE_MS } from "../domain/ticket-offer-proposal.ts";
import { ticketOfferProposalSchema as schema } from "../domain/ticket-offer-review.ts";
import { isStoredObservation } from "./stored-observation.ts";

export const ticketOffersDigest = (value: z.infer<typeof schema>) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Current editions that hold stored ticket-offer observations. */
export function listTicketOfferReviewEditions({ orm }: DatabaseReader) {
  return orm.public.FestivalEdition.where({ recordState: "CURRENT" })
    .where((edition) => edition.ticketOfferProposals.some())
    .orderBy((edition) => edition.year.desc())
    .select("id", "year")
    .all();
}

/** Reviewer readback only; not a canonical public inventory reader. Never falls
 * back to older data when the latest stored snapshot fails proof validation. */
export async function readPendingTicketOffers({ orm }: DatabaseReader, editionId: string) {
  const row = await orm.public.TicketOfferProposalSnapshot.where({ editionId })
    .orderBy((snapshot) => snapshot.observedAt.desc())
    .include("decision")
    .include("edition", (edition) => edition.include("festival"))
    .first();
  if (!row) return null;
  const proposal = validateSnapshot(row);
  const { decision } = row;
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
    festival: { slug: string } | null;
  } | null;
}) {
  const value = schema.parse(row.proposal);
  const { edition } = row;
  if (
    edition?.festival?.slug !== value.festivalSlug ||
    value.sourceUrl !== row.sourceUrl ||
    edition.recordState !== "CURRENT" ||
    edition.year !== value.editionYear ||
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
  database: Database,
  input: {
    snapshotId: string;
    expectedContentHash: string;
    decision: "approve" | "reject";
    actorId: string;
  },
) {
  if (!["approve", "reject"].includes(input.decision)) throw new Error("Invalid tier decision");
  return database.transaction(async (tx) => {
    const {
      AdminAuditEntry,
      FestivalEdition,
      TicketOfferProposalSnapshot,
      TicketOfferReviewDecision,
      User,
    } = tx.orm.public;
    const actor = await User.where({ id: input.actorId }).forShare().first();
    if (!proposalReviewerAllowed(actor)) {
      throw new AdminRequestError("concurrent_change", "Authorized tier reviewer required");
    }
    const snapshot = TicketOfferProposalSnapshot.where({ id: input.snapshotId });
    const { editionId } = await snapshot.select("editionId").firstOrThrow();
    await FestivalEdition.where({ id: editionId }).select("id").forUpdate().first();
    const row = await snapshot
      .include("decision")
      .include("edition", (edition) => edition.include("festival"))
      .firstOrThrow();
    const proposal = validateSnapshot(row);
    if (row.contentHash !== input.expectedContentHash)
      throw new AdminRequestError("revision_conflict", "Tier review revision conflict");
    const prior = row.decision;
    if (prior) {
      if (
        prior.contentHash === row.contentHash &&
        prior.decision === input.decision &&
        prior.actorId === actor.id
      )
        return prior;
      throw new AdminRequestError("already_decided", "Tier snapshot already decided");
    }
    const latest = await TicketOfferProposalSnapshot.where({ editionId })
      .orderBy((stored) => stored.observedAt.desc())
      .select("id")
      .firstOrThrow();
    if (latest.id !== row.id)
      throw new AdminRequestError("revision_conflict", "Superseded tier proposal");
    const age = Date.now() - Date.parse(proposal.observedAt);
    if (age < -60_000 || age > 86_400_000)
      throw new AdminRequestError("revision_conflict", "Expired tier proposal");
    const result = await TicketOfferReviewDecision.create({
      snapshotId: row.id,
      contentHash: row.contentHash,
      decision: input.decision,
      actorId: actor.id,
    });
    await AdminAuditEntry.create({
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
      metadata: { decisionId: result.id, editionId },
    });
    return result;
  });
}

/** The last approval of an edition at any age. A renewal compares with it, a page must not show it. */
export async function approvedTicketOffers({ orm }: DatabaseReader, editionId: string) {
  const row = await orm.public.TicketOfferProposalSnapshot.where({ editionId })
    .where((snapshot) => snapshot.decision.some({ decision: "approve" }))
    .orderBy((snapshot) => snapshot.observedAt.desc())
    .include("decision")
    .include("edition", (edition) => edition.include("festival"))
    .first();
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
    const approved = projectApprovedOffer(row);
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

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { Database, DatabaseReader, Fields } from "../database.ts";
import { z } from "zod";
import { proposalReviewerAllowed } from "../admin-policy.ts";
import { AdminRequestError } from "../admin-request-error.ts";
import {
  lifecycleProposalSchema as schema,
  publicEditionLifecycleSchema,
  type LifecycleProposal,
} from "../domain/edition-lifecycle-review.ts";
import { isStoredObservation } from "./stored-observation.ts";

const digest = (editionId: string, value: z.infer<typeof schema>, version: string) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        editionId,
        parserVersion: version,
        sourceUrl: value.sourceUrl,
        finalUrl: value.sourceUrl,
        httpStatus: 200,
        proposal: value,
      }),
    )
    .digest("hex");
const fresh = (observedAt: string) => {
  const age = Date.now() - Date.parse(observedAt);
  return age >= -60_000 && age <= 86_400_000;
};
type Target = {
  year: number;
  recordState: string;
  festival: { slug: string; officialUrl: string } | null;
} | null;
function validateTarget(edition: Target, proposal: z.infer<typeof schema>) {
  if (
    edition?.year !== proposal.editionYear ||
    edition.recordState !== "CURRENT" ||
    edition.festival?.slug !== proposal.festivalSlug ||
    edition.festival.officialUrl !== proposal.sourceUrl
  ) {
    throw new Error("Lifecycle target identity mismatch");
  }
}
/** Refuse a new official address while the current edition has a proposal, decided or not: validateTarget
 * would fail every catalogue read. The lock waits for a proposal that is being stored at the same time. */
export async function checkAddressChange(
  tx: DatabaseReader,
  editionId: string,
  officialUrl: string,
  next: unknown,
) {
  if (typeof next !== "string" || next.trim() === officialUrl.trim()) return;
  const { EditionLifecycleProposalSnapshot, FestivalEdition } = tx.orm.public;
  await FestivalEdition.where({ id: editionId }).forUpdate().select("id").first();
  if (await EditionLifecycleProposalSnapshot.where({ editionId }).select("id").first())
    throw new AdminRequestError(
      "pause_proposal_conflict",
      "The official address cannot change while the current edition has a pause proposal",
    );
}
type Snapshot = {
  id: string;
  editionId: string;
  sourceUrl: string;
  finalUrl: string;
  httpStatus: number;
  observedAt: Date;
  contentHash: string;
  parserVersion: string;
  proposal: unknown;
};
function validateSnapshot(row: Snapshot) {
  const proposal = schema.parse(row.proposal);
  if (
    row.sourceUrl !== proposal.sourceUrl ||
    row.finalUrl !== proposal.sourceUrl ||
    row.httpStatus !== 200 ||
    !isStoredObservation(row.observedAt, proposal.observedAt) ||
    row.contentHash !== digest(row.editionId, proposal, row.parserVersion)
  )
    throw new Error("Persisted lifecycle proof mismatch");
  return proposal;
}

/** Keep a verified announcement for the review. It changes no catalogue fact, decision or public notice.
 * A repeated announcement stays as it is. Only an undecided one is recorded again after it expired,
 * because a decision needs a fresh observation. The caller holds the lock on the edition. */
export async function stageEditionLifecycle(
  tx: DatabaseReader,
  input: { editionId: string; parserVersion: string; proposal: LifecycleProposal },
) {
  const { editionId, parserVersion } = input;
  const proposal = schema.parse(input.proposal);
  const { sourceUrl } = proposal;
  const observedAt = new Date(proposal.observedAt);
  const { EditionLifecycleProposalSnapshot, FestivalEdition } = tx.orm.public;
  const edition = await FestivalEdition.where({ id: editionId }).include("festival").firstOrThrow();
  validateTarget(edition, proposal);
  const prior = await EditionLifecycleProposalSnapshot.where({ editionId })
    .orderBy((row) => row.observedAt.desc())
    .include("decision")
    .first();
  if (prior) {
    // A damaged record is an error. A new observation must not hide it.
    const known = validateSnapshot(prior);
    const repeated = isDeepStrictEqual({ ...known, observedAt: proposal.observedAt }, proposal);
    if (observedAt <= new Date(known.observedAt)) return;
    if (repeated && (prior.decision || fresh(known.observedAt))) return;
  }
  await EditionLifecycleProposalSnapshot.create({
    editionId,
    sourceUrl,
    finalUrl: sourceUrl,
    httpStatus: 200,
    observedAt,
    parserVersion,
    contentHash: digest(editionId, proposal, parserVersion),
    proposal,
  });
}

/** INTERNAL reviewer read, not a public lifecycle. Reports an audited decision
 * when present; historical or already-decided evidence is ineligible for review. */
export async function readPendingEditionLifecycle({ orm }: DatabaseReader, editionId: string) {
  const row = await orm.public.EditionLifecycleProposalSnapshot.where({ editionId })
    .orderBy((snapshot) => snapshot.observedAt.desc())
    .include("edition", (edition) => edition.include("festival"))
    .include("decision", (decision) => decision.include("audit"))
    .first();
  if (!row) return null;
  const proposal = validateSnapshot(row);
  validateTarget(row.edition, proposal);
  const { decision } = row;
  if (decision) validateDecision(row, decision);
  return {
    id: row.id,
    contentHash: row.contentHash,
    reviewState: decision ? (decision.decision === "approve" ? "approved" : "rejected") : "pending",
    eligibleForReview: !decision && fresh(proposal.observedAt),
    proposal,
  };
}

type Decision = {
  snapshotId: string;
  contentHash: string;
  decision: string;
  actorId: string;
  audit: {
    actorId: string | null;
    actorLabel: string;
    action: string;
    resourceKind: string | null;
    resourceKey: string | null;
    target: string | null;
    evidence: unknown;
    createdAt: Date;
  } | null;
};
function validateDecision(row: Snapshot, value: Decision) {
  const audit = value.audit!;
  const action =
    value.decision === "approve" ? "EDITION_LIFECYCLE_APPROVED" : "EDITION_LIFECYCLE_REJECTED";
  if (
    !["approve", "reject"].includes(value.decision) ||
    value.snapshotId !== row.id ||
    value.contentHash !== row.contentHash ||
    audit.actorId !== value.actorId ||
    audit.actorLabel !== value.actorId ||
    audit.action !== action ||
    audit.resourceKind !== "FESTIVAL" ||
    audit.resourceKey !== schema.parse(row.proposal).festivalSlug ||
    audit.target !== row.id ||
    !auditEvidenceSchema.safeParse(audit.evidence).success ||
    Object.entries(evidence(row)).some(
      ([key, v]) => (audit.evidence as Record<string, unknown>)[key] !== v,
    )
  ) {
    throw new Error("Persisted lifecycle decision audit mismatch");
  }
}
const auditEvidenceSchema = z
  .object({
    contentHash: z.string(),
    sourceUrl: z.string(),
    observedAt: z.string(),
    editionId: z.string(),
  })
  .strict();
function evidence(row: Snapshot) {
  return {
    contentHash: row.contentHash,
    sourceUrl: row.sourceUrl,
    observedAt: schema.parse(row.proposal).observedAt,
    editionId: row.editionId,
  };
}

/** INTERNAL boundary, not an authenticated endpoint. actorId MUST come from a
 * validated session, never the request body. Rechecks role/allowlist under lock.
 * Decision+immutable admin audit commit atomically; no catalogue or public write. */
export async function decideEditionLifecycle(
  database: Database,
  input: {
    snapshotId: string;
    expectedContentHash: string;
    decision: "approve" | "reject";
    actorId: string;
  },
) {
  if (
    !["approve", "reject"].includes(input.decision) ||
    !/^[a-f0-9]{64}$/.test(input.expectedContentHash)
  ) {
    throw new Error("Invalid lifecycle decision or revision");
  }
  return database.transaction(async (tx) => {
    const {
      AdminAuditEntry,
      EditionLifecycleProposalSnapshot,
      EditionLifecycleReviewDecision,
      FestivalEdition,
      User,
    } = tx.orm.public;
    // Shared lock prevents concurrent role revocation from crossing this decision.
    const actor = await User.where({ id: input.actorId }).forShare().first();
    if (!proposalReviewerAllowed(actor)) {
      throw new AdminRequestError("concurrent_change", "Authorized lifecycle reviewer required");
    }
    const snapshot = EditionLifecycleProposalSnapshot.where({ id: input.snapshotId });
    const { editionId } = await snapshot.select("editionId").firstOrThrow();
    await FestivalEdition.where({ id: editionId }).select("id").forUpdate().first();
    const row = await snapshot
      .include("edition", (edition) => edition.include("festival"))
      .include("decision", (decision) => decision.include("audit"))
      .firstOrThrow();
    const proposal = validateSnapshot(row);
    validateTarget(row.edition, proposal);
    if (row.contentHash !== input.expectedContentHash)
      throw new AdminRequestError("revision_conflict", "Lifecycle revision conflict");
    const prior = row.decision;
    if (prior) {
      validateDecision(row, prior);
      if (prior.decision === input.decision && prior.actorId === actor.id) return prior;
      throw new AdminRequestError("already_decided", "Lifecycle snapshot already decided");
    }
    const latest = await EditionLifecycleProposalSnapshot.where({ editionId })
      .orderBy((stored) => stored.observedAt.desc())
      .select("id")
      .firstOrThrow();
    if (latest.id !== row.id || !fresh(proposal.observedAt))
      throw new AdminRequestError("revision_conflict", "Superseded or expired lifecycle proposal");
    const audit = await AdminAuditEntry.select("id").create({
      actorId: actor.id,
      actorLabel: actor.id,
      action:
        input.decision === "approve" ? "EDITION_LIFECYCLE_APPROVED" : "EDITION_LIFECYCLE_REJECTED",
      resourceKind: "FESTIVAL",
      resourceKey: proposal.festivalSlug,
      target: row.id,
      evidence: evidence(row),
    });
    return EditionLifecycleReviewDecision.create({
      snapshotId: row.id,
      contentHash: row.contentHash,
      decision: input.decision,
      actorId: actor.id,
      auditId: audit.id,
    });
  });
}

function validateLatestLifecycle(row: Snapshot & { edition: Target; decision: Decision | null }) {
  validateTarget(row.edition, validateSnapshot(row));
  if (row.decision) validateDecision(row, row.decision);
}

function projectApprovedLifecycle(approved: (Snapshot & { decision: Decision | null }) | null) {
  if (!approved) return null;
  const proposal = validateSnapshot(approved);
  if (!approved.decision) throw new Error("Missing approved lifecycle audit");
  validateDecision(approved, approved.decision);
  return publicEditionLifecycleSchema.parse({
    festivalSlug: proposal.festivalSlug,
    editionYear: proposal.editionYear,
    lifecycle: proposal.lifecycle,
    announcedReturnYear: proposal.announcedReturnYear,
    alternativeEvent: proposal.alternativeEvent,
    sourceUrl: proposal.sourceUrl,
    observedAt: proposal.observedAt,
    approvedAt: approved.decision.audit!.createdAt.toISOString(),
  });
}

/** Approved-only minimal public projection, not a catalogue mutation. New pending
 * or rejected observations do not inherit approval or erase the last approved
 * notice. The approved observation/audit times remain unchanged (no restamp).
 * Lifecycle facts remain historical after 24h; only new decisions require fresh
 * evidence. Unknown is null, never an inferred active edition. Any corrupt latest
 * or approved proof throws rather than presenting an older healthy fallback.
 * Not wired to the catalogue until all public CTA/SEO consumers honour hiatus.
 * Reads in the caller's RepeatableRead snapshot.
 * Group maxima are evaluated by PostgreSQL, so historical observations are not
 * all materialized merely to choose one record per current edition. */
export async function readApprovedEditionLifecyclesInSnapshot(
  tx: DatabaseReader,
  editionIds: string[],
) {
  const result = new Map<string, z.infer<typeof publicEditionLifecycleSchema>>();
  if (!editionIds.length) return result;
  const snapshots = tx.orm.public.EditionLifecycleProposalSnapshot;
  const latestGroups = await snapshots
    .where((row) => row.editionId.in(editionIds))
    .groupBy("editionId")
    .aggregate((row) => ({ observedAt: row.max("observedAt") }));
  if (!latestGroups.length) return result;
  const latest = await snapshots
    .where((row) => observedWith(row, latestGroups))
    .orderBy([(row) => row.observedAt.desc(), (row) => row.id.desc()])
    .include("edition", (edition) => edition.include("festival"))
    .include("decision", (decision) => decision.include("audit"))
    .all();
  // Validate every tied latest proof rather than allowing a corrupt observation
  // to disappear behind arbitrary ordering at the same observation timestamp.
  for (const row of latest) validateLatestLifecycle(row);
  const approvals = snapshots
    .where((row) => row.editionId.in(latestGroups.map(({ editionId }) => editionId)))
    .where((row) =>
      row.decision.some((decision) =>
        or(
          decision.decision.eq("approve"),
          decision.audit.some({ action: "EDITION_LIFECYCLE_APPROVED" }),
        ),
      ),
    );
  const approvedGroups = await approvals
    .groupBy("editionId")
    .aggregate((row) => ({ observedAt: row.max("observedAt") }));
  if (!approvedGroups.length) return result;
  const approved = await approvals
    .where((row) => observedWith(row, approvedGroups))
    .orderBy([(row) => row.observedAt.desc(), (row) => row.id.desc()])
    .include("decision", (decision) => decision.include("audit"))
    .all();
  for (const row of approved) {
    const notice = projectApprovedLifecycle(row);
    if (notice && !result.has(row.editionId)) result.set(row.editionId, notice);
  }
  return result;
}

const observedWith = (
  row: Fields<"EditionLifecycleProposalSnapshot">,
  groups: readonly { editionId: string; observedAt: Date | null }[],
) =>
  or(
    ...groups.map(({ editionId, observedAt }) =>
      and(row.editionId.eq(editionId), row.observedAt.eq(observedAt!)),
    ),
  );

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PrismaClient, Prisma } from "@prisma/client";
import { and, or } from "@prisma/orm-postgres/orm-client";
import type { DatabaseReader, Fields } from "../database.ts";
import { z } from "zod";
import { proposalReviewerAllowed } from "../admin-policy.ts";
import { AdminRequestError } from "../admin-request-error.ts";
import {
  lifecycleProposalSchema as schema,
  publicEditionLifecycleSchema,
  type LifecycleProposal,
} from "../domain/edition-lifecycle-review.ts";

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
const fresh = (at: Date) => {
  const age = Date.now() - at.getTime();
  return age >= -60_000 && age <= 86_400_000;
};
type Target = {
  year: number;
  recordState: string;
  festival: { slug: string; officialUrl: string };
};
function validateTarget(edition: Target, proposal: z.infer<typeof schema>) {
  if (
    edition.year !== proposal.editionYear ||
    edition.recordState !== "CURRENT" ||
    edition.festival.slug !== proposal.festivalSlug ||
    edition.festival.officialUrl !== proposal.sourceUrl
  ) {
    throw new Error("Lifecycle target identity mismatch");
  }
}
/** Refuse a new official address while the current edition has a proposal, decided or not: validateTarget
 * would fail every catalogue read. The lock waits for a proposal that is being stored at the same time. */
export async function checkAddressChange(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "editionLifecycleProposalSnapshot">,
  editionId: string,
  officialUrl: string,
  next: unknown,
) {
  if (typeof next !== "string" || next.trim() === officialUrl.trim()) return;
  await tx.$queryRaw`SELECT "id" FROM "FestivalEdition" WHERE "id" = ${editionId} FOR UPDATE`;
  if (await tx.editionLifecycleProposalSnapshot.findFirst({ where: { editionId } }))
    throw new AdminRequestError(
      "pause_proposal_conflict",
      "The official address cannot change while the current edition has a pause proposal",
    );
}
/** What a proof check reads, from either Prisma version (#1524). */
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
/** Before 2027 the sessions used the zone of the server in Berlin, so the column of an older proof is one or two
 * hours early. Its proposal has the exact time, and the hash covers that one. */
const storedDelays = [0, 3_600_000, 7_200_000];
function validateSnapshot(row: Snapshot) {
  const proposal = schema.parse(row.proposal);
  if (
    row.sourceUrl !== proposal.sourceUrl ||
    row.finalUrl !== proposal.sourceUrl ||
    row.httpStatus !== 200 ||
    !storedDelays.includes(Date.parse(proposal.observedAt) - row.observedAt.getTime()) ||
    row.contentHash !== digest(row.editionId, proposal, row.parserVersion)
  )
    throw new Error("Persisted lifecycle proof mismatch");
  return proposal;
}

/** Keep a verified announcement for the review. It changes no catalogue fact, decision or public notice.
 * A repeated announcement stays as it is. Only an undecided one is recorded again after it expired,
 * because a decision needs a fresh observation. The caller holds the lock on the edition. */
export async function stageEditionLifecycle(
  tx: Pick<Prisma.TransactionClient, "editionLifecycleProposalSnapshot" | "festivalEdition">,
  input: { editionId: string; parserVersion: string; proposal: LifecycleProposal },
) {
  const { editionId, parserVersion } = input;
  const proposal = schema.parse(input.proposal);
  const { sourceUrl } = proposal;
  const observedAt = new Date(proposal.observedAt);
  const edition = await tx.festivalEdition.findUniqueOrThrow({
    where: { id: editionId },
    include: { festival: true },
  });
  validateTarget(edition, proposal);
  const prior = await tx.editionLifecycleProposalSnapshot.findFirst({
    where: { editionId },
    orderBy: { observedAt: "desc" },
    include: { decision: true },
  });
  if (prior) {
    // A damaged record is an error. A new observation must not hide it.
    const known = validateSnapshot(prior);
    const repeated = isDeepStrictEqual({ ...known, observedAt: proposal.observedAt }, proposal);
    if (observedAt <= prior.observedAt || (repeated && (prior.decision || fresh(prior.observedAt))))
      return;
  }
  await tx.editionLifecycleProposalSnapshot.create({
    data: {
      editionId,
      sourceUrl,
      finalUrl: sourceUrl,
      httpStatus: 200,
      observedAt,
      parserVersion,
      contentHash: digest(editionId, proposal, parserVersion),
      proposal,
    },
  });
}

/** INTERNAL reviewer read, not a public lifecycle. Reports an audited decision
 * when present; historical or already-decided evidence is ineligible for review. */
export async function readPendingEditionLifecycle(db: PrismaClient, editionId: string) {
  const row = await db.editionLifecycleProposalSnapshot.findFirst({
    where: { editionId },
    orderBy: { observedAt: "desc" },
    include: { edition: { include: { festival: true } } },
  });
  if (!row) return null;
  const proposal = validateSnapshot(row);
  validateTarget(row.edition, proposal);
  const decision = await db.editionLifecycleReviewDecision.findUnique({
    where: { snapshotId: row.id },
    include: { audit: true },
  });
  if (decision) validateDecision(row, decision);
  return {
    id: row.id,
    contentHash: row.contentHash,
    reviewState: decision ? (decision.decision === "approve" ? "approved" : "rejected") : "pending",
    eligibleForReview: !decision && fresh(row.observedAt),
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
  db: PrismaClient,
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
  return db.$transaction(async (tx) => {
    // Shared lock prevents concurrent role revocation from crossing this decision.
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${input.actorId} FOR SHARE`;
    const actor = await tx.user.findUnique({ where: { id: input.actorId } });
    if (!proposalReviewerAllowed(actor)) {
      throw new AdminRequestError("concurrent_change", "Authorized lifecycle reviewer required");
    }
    const initial = await tx.editionLifecycleProposalSnapshot.findUniqueOrThrow({
      where: { id: input.snapshotId },
    });
    await tx.$queryRaw`SELECT "id" FROM "FestivalEdition" WHERE "id" = ${initial.editionId} FOR UPDATE`;
    const row = await tx.editionLifecycleProposalSnapshot.findUniqueOrThrow({
      where: { id: input.snapshotId },
      include: { edition: { include: { festival: true } } },
    });
    validateTarget(row.edition, validateSnapshot(row));
    if (row.contentHash !== input.expectedContentHash)
      throw new AdminRequestError("revision_conflict", "Lifecycle revision conflict");
    const prior = await tx.editionLifecycleReviewDecision.findUnique({
      where: { snapshotId: row.id },
      include: { audit: true },
    });
    if (prior) {
      validateDecision(row, prior);
      if (prior.decision === input.decision && prior.actorId === actor.id) return prior;
      throw new AdminRequestError("already_decided", "Lifecycle snapshot already decided");
    }
    const latest = await tx.editionLifecycleProposalSnapshot.findFirstOrThrow({
      where: { editionId: row.editionId },
      orderBy: { observedAt: "desc" },
    });
    if (latest.id !== row.id || !fresh(row.observedAt))
      throw new AdminRequestError("revision_conflict", "Superseded or expired lifecycle proposal");
    const audit = await tx.adminAuditEntry.create({
      data: {
        actorId: actor.id,
        actorLabel: actor.id,
        action:
          input.decision === "approve"
            ? "EDITION_LIFECYCLE_APPROVED"
            : "EDITION_LIFECYCLE_REJECTED",
        resourceKind: "FESTIVAL",
        resourceKey: schema.parse(row.proposal).festivalSlug,
        target: row.id,
        evidence: evidence(row),
      },
    });
    return tx.editionLifecycleReviewDecision.create({
      data: {
        snapshotId: row.id,
        contentHash: row.contentHash,
        decision: input.decision,
        actorId: actor.id,
        auditId: audit.id,
      },
      include: { audit: true },
    });
  });
}

/** Approved-only minimal public projection, not a catalogue mutation. New pending
 * or rejected observations do not inherit approval or erase the last approved
 * notice. The approved observation/audit times remain unchanged (no restamp).
 * Lifecycle facts remain historical after 24h; only new decisions require fresh
 * evidence. Unknown is null, never an inferred active edition. Any corrupt latest
 * or approved proof throws rather than presenting an older healthy fallback.
 * Not wired to the catalogue until all public CTA/SEO consumers honour hiatus. */
export async function readApprovedEditionLifecycle(db: PrismaClient, editionId: string) {
  return db.$transaction((tx) => readApprovedEditionLifecycleInSnapshot(tx, editionId), {
    isolationLevel: "RepeatableRead",
  });
}

/** Compose with another public projection in the caller's RepeatableRead snapshot. */
export async function readApprovedEditionLifecycleInSnapshot(
  tx: Pick<Prisma.TransactionClient, "editionLifecycleProposalSnapshot">,
  editionId: string,
) {
  const latest = await tx.editionLifecycleProposalSnapshot.findFirst({
    where: { editionId },
    orderBy: { observedAt: "desc" },
    include: { edition: { include: { festival: true } }, decision: { include: { audit: true } } },
  });
  if (!latest) return null;
  validateLatestLifecycle(latest);
  const approved = await tx.editionLifecycleProposalSnapshot.findFirst({
    // Include immutable approval audits as well: mutating a decision to
    // "reject" must not silently hide that approval and revive an older one.
    where: {
      editionId,
      OR: [
        { decision: { decision: "approve" } },
        { decision: { audit: { action: "EDITION_LIFECYCLE_APPROVED" } } },
      ],
    },
    orderBy: { observedAt: "desc" },
    include: { decision: { include: { audit: true } } },
  });
  return projectApprovedLifecycle(approved);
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

/** Batch the same fail-closed reads in the caller's RepeatableRead snapshot.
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
  for (const row of latest) validateLatestLifecycle({ ...row, edition: row.edition! });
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

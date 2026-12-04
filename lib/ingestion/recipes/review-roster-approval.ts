import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publishReviewedRosterAdditions } from "../../catalog/publication.ts";
import { lockRecipeHeadlinerPlan } from "./review-headliner-plan.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { lockRecipeRosterPlan } from "./review-roster-plan.ts";
import { lineupApprovalIntent, lineupIdentitySelection } from "./review-receipt.ts";

export const recipeRosterApprovalAction = "ingestion.recipe.approve-roster-additions";
export const recipeHeadlinerApprovalAction = "ingestion.recipe.approve-headliner-additions";
const id = z.string().min(1).max(128);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const evidenceIntent = z.strictObject({
  action: z.literal("recipe.review-headliner-evidence.v1"),
  candidateId: id,
  captureId: id,
  manifestSha256: digest,
  sourceId: id,
  pinId: id,
  editionId: id,
  editionYear: z.number().int().min(1000).max(9999),
  baselineSha256: digest,
  evidenceSha256: digest,
});
const selection = {
  artists: lineupApprovalIntent.shape.artists,
  additions: z.union([z.tuple([]), lineupIdentitySelection]),
};
const headlinerIntent = z.strictObject({
  action: z.literal("recipe.review-headliner-additions.v1"),
  evidence: evidenceIntent,
  ...selection,
});
const rosterIntent = z.strictObject({
  action: z.literal("recipe.review-roster-additions.v1"),
  evidence: evidenceIntent,
  proofSha256: digest,
  headliners: z.strictObject(selection),
  lineup: z.strictObject(selection),
});
const approvalIntent = z.discriminatedUnion("action", [headlinerIntent, rosterIntent]);
type ApprovalIntent = z.output<typeof approvalIntent>;
const actionFor = (intent: ApprovalIntent) =>
  intent.action === "recipe.review-roster-additions.v1"
    ? recipeRosterApprovalAction
    : recipeHeadlinerApprovalAction;

function reviewedDelta(intent: ApprovalIntent) {
  const featured = "headliners" in intent ? intent.headliners.additions : intent.additions;
  const regular = "lineup" in intent ? intent.lineup.additions : [];
  return {
    featured,
    regular,
    fields: [...(featured.length ? ["headliners"] : []), ...(regular.length ? ["lineup"] : [])],
  };
}
const receiptSchema = z.strictObject({
  version: z.literal(1),
  intent: approvalIntent,
  publicationId: id.nullable(),
});
const conflict = { status: "blocked", reason: "decisionConflict" } as const;
const approved = (auditId: string, publicationId: string | null) =>
  ({ status: "approved", auditId, publicationId }) as const;

async function readRosterDecision(
  tx: Prisma.TransactionClient,
  actorId: string,
  intent: ApprovalIntent,
  publicationKey: string,
) {
  const [existing, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      action: { in: [recipeHeadlinerApprovalAction, recipeRosterApprovalAction] },
      target: intent.evidence.candidateId,
    },
    select: { id: true, actorId: true, action: true, metadata: true },
    take: 2,
  });
  if (!existing) return null;
  const decoded = receiptSchema.safeParse(existing.metadata);
  if (
    duplicate ||
    existing.actorId !== actorId ||
    existing.action !== actionFor(intent) ||
    !decoded.success ||
    !isDeepStrictEqual(decoded.data.intent, intent)
  )
    return conflict;
  const { publicationId } = decoded.data;
  const publication = await tx.catalogPublication.findUnique({
    where: { sourceId: publicationKey },
    select: {
      id: true,
      source: true,
      editionYear: true,
      fields: true,
      affectedArtistIds: true,
      evidence: true,
    },
  });
  const { fields, featured, regular } = reviewedDelta(intent);
  if (
    fields.length > 0 !== (publicationId !== null) ||
    (publication?.id ?? null) !== publicationId ||
    (publication &&
      (publication.source !== "INGESTION" ||
        publication.editionYear !== intent.evidence.editionYear ||
        !isDeepStrictEqual(publication.fields, fields) ||
        !isDeepStrictEqual(publication.affectedArtistIds, [...featured, ...regular].sort()) ||
        !isDeepStrictEqual((publication.evidence as { intent?: unknown } | null)?.intent, intent)))
  )
    return conflict;
  return approved(existing.id, publicationId);
}

/** Internal headliner-only decision. Never updates the candidate or grants ordinary lineup approval. */
export function approveRecipeHeadlinerAdditions(
  db: PrismaClient,
  actorId: string,
  submitted: unknown,
) {
  return approveRosterDecision(db, actorId, headlinerIntent.parse(submitted));
}

/** Internal decision for both billing groups. No draft registration or route is enabled here. */
export function approveRecipeRosterAdditions(
  db: PrismaClient,
  actorId: string,
  submitted: unknown,
) {
  return approveRosterDecision(db, actorId, rosterIntent.parse(submitted));
}

function approveRosterDecision(db: PrismaClient, actorId: string, intent: ApprovalIntent) {
  const { candidateId, captureId, manifestSha256, editionId, editionYear } = intent.evidence;
  const sourceId = `recipe-review-headliners:${candidateId}`;
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const previous = await readRosterDecision(tx, actorId, intent, sourceId);
      if (previous) return previous;
      const key = { candidateId, captureId, manifestSha256, actorId };
      const plan =
        "headliners" in intent
          ? await lockRecipeRosterPlan(tx, key, {
              evidenceIntent: intent.evidence,
              headliners: intent.headliners.artists,
              lineup: intent.lineup.artists,
            })
          : await lockRecipeHeadlinerPlan(tx, key, {
              evidenceIntent: intent.evidence,
              artists: intent.artists,
            });
      if (plan.status === "blocked") return plan;
      if (!isDeepStrictEqual(plan.intent, intent))
        return { status: "blocked", reason: "intentMismatch" } as const;

      const { fields, featured, regular } = reviewedDelta(intent);
      const ordinary = plan.proof.ordinaryLineup;
      if (regular.length && !ordinary) throw new Error("Reviewed ordinary lineup evidence missing");
      const publication = await publishReviewedRosterAdditions(tx, {
        sourceId,
        editionId,
        editionYear,
        festivalSlug: plan.festivalSlug,
        headliners: { artistIds: featured, lineupSource: plan.proof.headliners.evidence },
        ...(ordinary && { lineup: { artistIds: regular, lineupSource: ordinary.evidence } }),
        evidence: { intent, proof: plan.proof },
      });
      if (fields.length && !publication) throw new Error("Reviewed roster publication missing");
      const publicationId = publication?.id ?? null;
      const receipt = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: actionFor(intent),
          target: candidateId,
          metadata: { version: 1, intent, publicationId },
        },
        select: { id: true },
      });
      return approved(receipt.id, publicationId);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

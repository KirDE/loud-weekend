import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { publishReviewedLineupAdditions } from "../../catalog/publication.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import {
  finalLineupBlocksAdditions,
  hasRosterOnlyIdentityProof,
  MAX_ROSTER_PROOF_ARTISTS,
  planLineupReview,
  prepareLineupReview,
  scopedLineupOrderEvidence,
  type ScopedLineupReviewPolicy,
} from "./review-lineup-plan.ts";
import { lockLinkedRecipeIdentities, readLinkedRecipeIdentities } from "./review-identities.ts";
import { requireRecipeAdministrator } from "./drafts.ts";
import { lockCompletedRecipeCandidate, lockRecipeReviewAdministrator } from "./review-preflight.ts";
import {
  lineupApprovalAction,
  lineupDecisionIntent,
  lineupIdentitySelection,
  readRecipeApproval,
  recipeReviewPublicationKey,
  recordRecipeApproval,
} from "./review-receipt.ts";
import { MAX_FIELD_VALUES } from "./schema.ts";
import { readSealedRecipeManifest, readSealedRecipePair } from "./sealed-replay.ts";

function readRosterIdentityIndex(tx: Prisma.TransactionClient) {
  // A roster-only mapping still needs a unique global owner. Fail closed if
  // the snapshot cannot prove uniqueness within the bounded read.
  return tx.artist.findMany({
    orderBy: { id: "asc" },
    take: MAX_ROSTER_PROOF_ARTISTS + 1,
    select: { id: true, slug: true, name: true, aliases: true, identityState: true },
  });
}

const receiptId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u);
const scopedLineupAuditEvidence = z.object({
  candidateId: receiptId,
  sourceId: receiptId,
  editionId: receiptId,
  expectedYear: z.int(),
  reviewScope: z.literal("scopedLineupAdditions"),
  scopedLineupOrder: scopedLineupOrderEvidence,
  captures: z.unknown(),
  lineup: z
    .array(
      z.object({
        kind: z.literal("artist"),
        assertion: z.literal("announced"),
        value: z.object({
          billingText: z.string().min(1).max(500),
          billingClaim: z.literal("unspecified"),
          identity: z.object({ status: z.literal("resolved"), artistId: receiptId }),
        }),
        evidence: z.unknown(),
      }),
    )
    .min(1)
    .max(MAX_FIELD_VALUES),
});

async function matchesScopedLineupCapture(
  tx: Prisma.TransactionClient,
  intent: z.infer<typeof lineupDecisionIntent>,
  evidence: z.infer<typeof scopedLineupAuditEvidence>,
) {
  const run = await tx.importerRecipeCaptureRun.findUnique({
    where: { id: intent.captureId },
    select: {
      sourceId: true,
      recordedBy: true,
      manifestSha256: true,
      manifest: true,
      draft: { select: { editionId: true, binding: true, recipe: true } },
    },
  });
  const { scopedLineupOrder: order } = evidence;
  if (
    !run ||
    run.sourceId !== order.sourceId ||
    run.draft.editionId !== order.editionId ||
    run.recordedBy !== RECIPE_WORKER_LABEL ||
    run.manifestSha256 !== intent.manifestSha256
  )
    return false;
  const manifest = readSealedRecipeManifest(run.manifest, intent.manifestSha256);
  if (manifest?.version !== 2 || manifest.documents.length !== 1) return false;
  const [document] = manifest.documents;
  const pair = readSealedRecipePair(run.draft.binding, run.draft.recipe, manifest.pairSha256);
  return (
    !!pair &&
    pair.recipe.steps[0].lineupCardInterval?.reviewPolicy === "additive" &&
    pair.binding.editionYear === evidence.expectedYear &&
    pair.binding.origin + pair.binding.entryPath === order.sourceUrl &&
    document.format === "html" &&
    document.url === order.sourceUrl
  );
}

async function readScopedLineupOrder(
  tx: Prisma.TransactionClient,
  {
    sourceId,
    editionId,
    festivalSlug,
    editionYear,
  }: {
    sourceId: string;
    editionId: string;
    festivalSlug: string;
    editionYear: number;
  },
) {
  const latest = await tx.catalogPublication.findFirst({
    where: {
      festivalSlug,
      editionYear,
      AND: [
        { evidence: { path: ["reviewScope"], equals: "scopedLineupAdditions" } },
        { evidence: { path: ["sourceId"], equals: sourceId } },
        { evidence: { path: ["editionId"], equals: editionId } },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, sourceId: true, actorLabel: true, evidence: true },
  });
  if (!latest) return { status: "unavailable" as const };
  const invalid = { status: "invalid" as const };
  const prefix = recipeReviewPublicationKey("");
  const id = receiptId.safeParse(latest.sourceId.slice(prefix.length));
  if (!latest.sourceId.startsWith(prefix) || !id.success || latest.actorLabel !== "administrator")
    return invalid;
  const candidateId = id.data;
  const approval = await readRecipeApproval(tx, candidateId);
  if (
    approval.status !== "approved" ||
    approval.publicationId !== latest.id ||
    !("artists" in approval.intent)
  )
    return invalid;
  const audit = await tx.adminAuditEntry.findUnique({
    where: { id: approval.auditId },
    select: { metadata: true },
  });
  const audited = scopedLineupAuditEvidence.safeParse(audit?.metadata);
  const published = scopedLineupAuditEvidence.safeParse(latest.evidence);
  if (!audited.success || !published.success || !isDeepStrictEqual(audited.data, published.data))
    return invalid;
  const { data: evidence } = audited;
  const { scopedLineupOrder: order } = evidence;
  const selected = new Map(
    approval.intent.artists.map(({ billingText, artistId }) => [billingText, artistId]),
  );
  if (
    evidence.candidateId !== candidateId ||
    evidence.sourceId !== sourceId ||
    order.sourceId !== sourceId ||
    evidence.editionId !== editionId ||
    order.editionId !== editionId ||
    evidence.expectedYear !== editionYear ||
    evidence.lineup.length !== order.sourceOrder.length ||
    approval.intent.artists.length !== order.sourceOrder.length ||
    evidence.lineup.some(
      ({ value }, index) =>
        value.identity.artistId !== order.sourceOrder[index] ||
        value.identity.artistId !== selected.get(value.billingText),
    ) ||
    !(await matchesScopedLineupCapture(tx, approval.intent, evidence))
  )
    return invalid;
  return { status: "verified" as const, order };
}

function readLineupFinality(tx: Prisma.TransactionClient, editionId: string) {
  return tx.festivalEdition.findUniqueOrThrow({
    where: { id: editionId },
    select: { finalLineupFingerprint: true },
  });
}

/** Preview only: an administrator must deliberately select IDs and compare sealed billing evidence. */
export function inspectRecipeLineupIdentities(
  db: PrismaClient,
  actorId: string,
  artistIds: string[],
) {
  const ids = lineupIdentitySelection.parse(artistIds);
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await requireRecipeAdministrator(tx, actorId);
      return readLinkedRecipeIdentities(tx, ids);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

/** Apply only explicitly mapped, sealed additive billings. No identity is inferred or created. */
export function approveRecipeLineup(
  db: PrismaClient,
  input: z.input<typeof lineupDecisionIntent> & { candidateId: string; actorId: string },
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = lineupDecisionIntent.parse(rawIntent);
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const blocked = (reason: string) => ({ status: "blocked" as const, reason });
      const previous = await readRecipeApproval(tx, candidateId);
      if (previous.status !== "missing") {
        return previous.status === "approved" &&
          previous.actorId === actorId &&
          isDeepStrictEqual(previous.intent, intent)
          ? {
              status: "approved" as const,
              auditId: previous.auditId,
              publicationId: previous.publicationId,
            }
          : blocked("decisionConflict");
      }
      const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
      if (match.status !== "applicationMatch") return match;
      const { attempt, baseline, checkedAt, observationPreview, festivalSlug, preview } = match;
      const { batch } = observationPreview;
      const prepared = prepareLineupReview(batch, intent.artists);
      if (prepared.status === "blocked") return prepared;
      const { ids } = prepared;

      const identities = await lockLinkedRecipeIdentities(tx, ids);
      const { reviewScope } = match;
      let policy: ScopedLineupReviewPolicy | undefined;
      if (reviewScope) {
        const globalArtists = await readRosterIdentityIndex(tx);
        if (reviewScope === "scopedLineupAdditions") {
          const prior = await readScopedLineupOrder(tx, {
            sourceId: attempt.sourceId,
            editionId: attempt.editionId,
            festivalSlug,
            editionYear: baseline.year,
          });
          if (prior.status === "invalid") return blocked("scopedLineupOrderEvidenceInvalid");
          policy = {
            scope: reviewScope,
            globalArtists,
            editionStatus: baseline.status,
            finality: {
              completeness: baseline.completeness,
              ...(await readLineupFinality(tx, attempt.editionId)),
            },
            priorOrder: prior.status === "verified" ? prior.order : undefined,
          };
        } else policy = { scope: reviewScope, globalArtists };
      }
      const plan = planLineupReview(
        prepared,
        baseline.lineup,
        identities,
        preview.observations.lineup,
        policy,
      );
      if (plan.status === "blocked") return plan;
      const rosterOnly = intent.artists.filter(({ identitySha256 }) => identitySha256 === null);
      if (
        !policy &&
        rosterOnly.length &&
        !hasRosterOnlyIdentityProof(rosterOnly, await readRosterIdentityIndex(tx))
      )
        return blocked("rosterIdentityNotEstablished");
      const { additions, resolved } = plan;
      if (!policy && additions.length) {
        const edition = await readLineupFinality(tx, attempt.editionId);
        if (finalLineupBlocksAdditions({ ...baseline, ...edition })) {
          return blocked("finalLineupRequiresReview");
        }
      }
      const evidence = {
        candidateId,
        attemptPinId: attempt.id,
        generation: attempt.generation,
        ...batch.context,
        lineup: resolved.batch.observations,
        captures: batch.steps,
        ...(reviewScope && {
          reviewScope,
          lineupInterval: match.lineupInterval,
        }),
        ...(plan.scopedLineupOrder && { scopedLineupOrder: plan.scopedLineupOrder }),
      };
      const lineupSource = preview.observations.lineup?.evidence;
      if (!lineupSource) return blocked("unsupportedClaims");
      const publication =
        reviewScope && !additions.length
          ? null
          : await publishReviewedLineupAdditions(tx, {
              sourceId: recipeReviewPublicationKey(candidateId),
              editionId: attempt.editionId,
              festivalSlug,
              editionYear: baseline.year,
              artistIds: additions,
              lineupSource,
              evidence,
              ...(reviewScope === "scopedLineupAdditions" && {
                effects: "scopedAdditiveLineup" as const,
              }),
            });
      return recordRecipeApproval(tx, {
        candidateId,
        actorId,
        checkedAt,
        publicationId: publication?.id ?? null,
        action: lineupApprovalAction,
        metadata: { intent, ...evidence },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

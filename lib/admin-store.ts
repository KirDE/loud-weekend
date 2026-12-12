import { CanonicalReviewConflict } from "@/lib/catalog/admin-review-conflict";
import {
  preparePlaylistDraft,
  publishAdminPlaylistChange,
} from "@/lib/catalog/admin-playlist-publication";
import { prepareLogoDraft, publishAdminLogoChange } from "@/lib/catalog/admin-logo-publication";
import {
  prepareArtistDraft,
  publishAdminArtistChange,
} from "@/lib/catalog/admin-artist-publication";
import { assertAdminArtistReviewAllowed } from "@/lib/catalog/admin-artist-review";
import { proposalReviewerAllowed } from "@/lib/admin-policy";
import {
  assertFreshReviewedSpotifyIdentityEvidence,
  parseReviewedSpotifyIdentityEvidence,
  parseReviewedSpotifyIdentityProposal,
  prepareReviewedSpotifyIdentityEvidence,
  publishReviewedSpotifyIdentity,
  readReviewedSpotifyIdentityBaseline,
  reviewedSpotifyIdentityEvidenceSha256,
} from "@/lib/catalog/reviewed-spotify-identity";
import { spotifyIdentityField } from "@/lib/catalog/spotify-identity-publication";
import {
  type AdminChange,
  AdminChangeStatus,
  AdminDraftStatus,
  AdminResourceKind,
  AdminRunStatus,
  Prisma,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mapSource } from "@/lib/sources/repository";
import {
  claimDueSources,
  claimRefreshRecipeLease,
  completeSourceLease,
  releaseOwnedSourceLease,
} from "@/lib/ingestion/lease";
import { executeDueRecipe } from "@/lib/ingestion/recipes/due-worker";
import { readEarlyObservationPause } from "@/lib/ingestion/recipes/early-observation-receipt";
import { lockRecipeReviewAdministrator } from "@/lib/ingestion/recipes/review-preflight";
import { evaluateCandidate } from "@/lib/ingestion/policy";
import type { Festival } from "@/lib/domain/festival";
import { fetchSource } from "@/lib/ingestion/fetch";
import { db } from "@/lib/db";
import { publishAdminFestivalChange } from "@/lib/catalog/publication";
import { readCatalog } from "@/lib/catalog/repository";
import { extractFestivalCandidate } from "@/lib/ingestion/extract";

const json = (value: unknown) => value as Prisma.InputJsonValue;
const kind = (value: string) =>
  AdminResourceKind[value.toUpperCase() as keyof typeof AdminResourceKind];
const spotifyIdentityEvidenceKind = "spotify-identity-draft";
type SpotifyIdentityProof = Awaited<ReturnType<typeof prepareReviewedSpotifyIdentityEvidence>>;
type AdminActor = { id: string; email: string };

function spotifyIdentityStage(
  change: Pick<AdminChange, "id" | "draftId" | "beforeValue" | "afterValue">,
  proof: SpotifyIdentityProof,
) {
  return {
    changeId: change.id,
    draftId: change.draftId,
    artistId: proof.artistId,
    proofSha256: reviewedSpotifyIdentityEvidenceSha256(proof),
    beforeValue: change.beforeValue,
    afterValue: change.afterValue,
  };
}

export class SpotifyIdentityReviewForbiddenError extends Error {
  constructor() {
    super("Spotify identity review requires an administrator");
  }
}

function isSpotifyIdentityChange(change: Pick<AdminChange, "resourceKind" | "field">) {
  return change.resourceKind === AdminResourceKind.ARTIST && change.field === spotifyIdentityField;
}

async function requireSpotifyIdentityAdmin(
  client: Pick<Prisma.TransactionClient, "user">,
  actor: AdminActor,
) {
  const user = await client.user.findUnique({
    where: { id: actor.id },
    select: { id: true, email: true, role: true, passwordHash: true, emailVerifiedAt: true },
  });
  if (user?.role !== "ADMIN" || user.email !== actor.email || !proposalReviewerAllowed(user))
    throw new SpotifyIdentityReviewForbiddenError();
}

async function lockSpotifyIdentityAdmin(tx: Prisma.TransactionClient, actor: AdminActor) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
  await requireSpotifyIdentityAdmin(tx, actor);
}

async function verifySpotifyIdentityDraft(
  resourceKey: string,
  submitted: unknown,
  actor: AdminActor,
) {
  await requireSpotifyIdentityAdmin(db, actor);
  const proposal = parseReviewedSpotifyIdentityProposal(submitted);
  const artist = await db.artist.findUnique({ where: { slug: resourceKey }, select: { id: true } });
  if (artist?.id !== proposal.artistId) throw new Error("Select the exact canonical artist");
  return prepareReviewedSpotifyIdentityEvidence(proposal);
}

export async function adminSnapshot() {
  const [drafts, resources, changes, runs, audit, submissions, sourceHealth] = await Promise.all([
    db.adminDraft.findMany({ orderBy: { updatedAt: "desc" }, take: 100 }),
    db.adminResourceState.findMany({ orderBy: { updatedAt: "desc" }, take: 100 }),
    db.adminChange.findMany({ orderBy: { createdAt: "desc" }, take: 100 }),
    db.adminParserRun.findMany({ orderBy: { startedAt: "desc" }, take: 100 }),
    db.adminAuditEntry.findMany({ orderBy: { createdAt: "desc" }, take: 200 }),
    db.festivalSubmission.findMany({
      include: { audit: { orderBy: { createdAt: "asc" } } },
      orderBy: { submittedAt: "desc" },
      take: 100,
    }),
    db.festivalSource.findMany({
      select: {
        id: true,
        festivalSlug: true,
        consecutiveFailures: true,
        failureStartedAt: true,
        deprecatedAt: true,
        nextRunAt: true,
      },
      orderBy: { festivalSlug: "asc" },
      take: 1000,
    }),
  ]);
  return { drafts, resources, changes, runs, audit, submissions, sourceHealth };
}

export async function parserRunLog(id: string) {
  if (!id) throw new Error("Parser run not found");
  const run = await db.adminParserRun.findUnique({
    where: { id },
    select: {
      id: true,
      festivalSlug: true,
      status: true,
      startedAt: true,
      finishedAt: true,
      log: true,
    },
  });
  if (!run) throw new Error("Parser run not found");
  return run;
}

export async function decideSubmission(
  reference: string,
  decision: "approve" | "reject",
  reviewNote: string,
  actor: { id: string; email: string },
) {
  return db.$transaction(
    async (tx) => {
      const submission = await tx.festivalSubmission.findUnique({
        where: { publicReference: reference },
      });
      if (!submission || submission.status !== "PENDING")
        throw new Error("Submission is not pending");
      const status = decision === "approve" ? "APPROVED" : "REJECTED";
      const changed = await tx.festivalSubmission.updateMany({
        where: { id: submission.id, status: "PENDING" },
        data: {
          status,
          reviewedAt: new Date(),
          reviewedById: actor.id,
          reviewNote: reviewNote || null,
        },
      });
      if (changed.count !== 1) throw new Error("Submission was reviewed concurrently");
      await tx.festivalSubmissionAudit.create({
        data: {
          submissionId: submission.id,
          actorId: actor.id,
          action: status,
          detail: { actor: actor.email, reviewNote: reviewNote || null },
        },
      });
      return tx.festivalSubmission.findUniqueOrThrow({
        where: { id: submission.id },
        include: { audit: { orderBy: { createdAt: "asc" } } },
      });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

async function draftChanges(
  tx: Prisma.TransactionClient,
  draft: { id: string; resourceKind: AdminResourceKind; resourceKey: string; baseRevision: number },
  values: Record<string, unknown>,
  before: Record<string, unknown>,
  spotifyProof?: SpotifyIdentityProof,
) {
  const { resourceKind, resourceKey, baseRevision } = draft;
  const artistValues = spotifyProof
    ? Object.fromEntries(Object.entries(values).filter(([field]) => field !== spotifyIdentityField))
    : values;
  const artistDraft =
    resourceKind === AdminResourceKind.ARTIST
      ? await prepareArtistDraft(tx, resourceKey, artistValues)
      : null;
  const logoDraft =
    resourceKind === AdminResourceKind.ASSET
      ? await prepareLogoDraft(tx, resourceKey, values)
      : null;
  const playlistDraft =
    resourceKind === AdminResourceKind.PLAYLIST
      ? await preparePlaylistDraft(tx, resourceKey, values)
      : null;
  const changes =
    artistDraft?.changes ??
    logoDraft?.changes ??
    playlistDraft?.changes ??
    Object.entries(values).map(([field, afterValue]) => ({
      field,
      beforeValue: before[field] ?? null,
      afterValue: afterValue ?? null,
    }));
  const queuedChanges: { field: string; beforeValue: unknown; afterValue: unknown }[] = [
    ...changes,
  ];
  if (spotifyProof) {
    if (artistDraft?.artistId !== spotifyProof.artistId)
      throw new CanonicalReviewConflict("The reviewed artist identity has changed");
    queuedChanges.push({
      field: spotifyIdentityField,
      beforeValue: await readReviewedSpotifyIdentityBaseline(
        tx,
        artistDraft.artistId,
        spotifyProof,
      ),
      afterValue: { spotifyId: spotifyProof.spotifyId },
    });
  }
  const sourceEvidence = {
    kind: "operator-draft",
    draftId: draft.id,
    ...(artistDraft
      ? { kind: "artist-draft", artistId: artistDraft.artistId }
      : logoDraft
        ? { kind: "logo-draft", festivalId: logoDraft.festivalId }
        : playlistDraft
          ? { kind: "playlist-draft", editionId: playlistDraft.editionId }
          : {}),
  };
  const data = queuedChanges.map(({ field, beforeValue, afterValue }) => ({
    field,
    resourceKind,
    resourceKey,
    baseRevision,
    beforeValue: beforeValue === null ? Prisma.JsonNull : json(beforeValue),
    afterValue: afterValue === null ? Prisma.JsonNull : json(afterValue),
    sourceEvidence:
      field === spotifyIdentityField && spotifyProof
        ? {
            kind: spotifyIdentityEvidenceKind,
            draftId: draft.id,
            artistId: spotifyProof.artistId,
            proof: spotifyProof,
            proofSha256: reviewedSpotifyIdentityEvidenceSha256(spotifyProof),
          }
        : sourceEvidence,
    confidence: 100,
    draftId: draft.id,
  }));
  if (!spotifyProof) {
    await tx.adminChange.createMany({ data });
    return null;
  }
  const queued = await tx.adminChange.createManyAndReturn({
    data,
    select: { id: true, draftId: true, field: true, beforeValue: true, afterValue: true },
  });
  const spotifyChange = queued.find(({ field }) => field === spotifyIdentityField);
  if (!spotifyChange) throw new Error("Spotify identity draft could not be staged");
  return spotifyIdentityStage(spotifyChange, spotifyProof);
}

export async function saveDraft(
  input: { resourceKind: string; resourceKey: string; baseRevision: number; values: unknown },
  actor: { id: string; email: string },
) {
  const resourceKind = kind(input.resourceKind);
  if (
    !resourceKind ||
    !input.resourceKey ||
    !Number.isInteger(input.baseRevision) ||
    typeof input.values !== "object" ||
    !input.values ||
    Array.isArray(input.values)
  )
    throw new Error("Invalid draft");
  const values = input.values as Record<string, unknown>;
  if (!Object.keys(values).length) throw new Error("Draft has no fields");
  const spotifyProof =
    resourceKind === AdminResourceKind.ARTIST && Object.hasOwn(values, spotifyIdentityField)
      ? await verifySpotifyIdentityDraft(input.resourceKey, values[spotifyIdentityField], actor)
      : undefined;
  return db.$transaction(
    async (tx) => {
      if (spotifyProof) await lockSpotifyIdentityAdmin(tx, actor);
      const resource = await tx.adminResourceState.findUnique({
        where: { resourceKind_resourceKey: { resourceKind, resourceKey: input.resourceKey } },
      });
      const currentRevision = resource?.revision ?? 0;
      if (input.baseRevision !== currentRevision)
        throw new Error(`Revision conflict: expected ${currentRevision}`);
      const latestDraft = await tx.adminDraft.findFirst({
        where: { resourceKind, resourceKey: input.resourceKey },
        orderBy: { revision: "desc" },
        select: { revision: true },
      });
      // Pending and rejected drafts still occupy their draft revisions.
      const draftRevision = Math.max(currentRevision, latestDraft?.revision ?? 0) + 1;
      const draft = await tx.adminDraft.create({
        data: {
          resourceKind,
          resourceKey: input.resourceKey,
          baseRevision: currentRevision,
          revision: draftRevision,
          status: AdminDraftStatus.QUEUED,
          values: json(values),
          validation: json({ valid: true, checkedAt: new Date().toISOString() }),
          createdById: actor.id,
        },
      });
      const before =
        resource?.values && typeof resource.values === "object" && !Array.isArray(resource.values)
          ? (resource.values as Record<string, unknown>)
          : {};
      const spotifyStage = await draftChanges(tx, draft, values, before, spotifyProof);
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "DRAFT_SAVED",
          resourceKind,
          resourceKey: input.resourceKey,
          afterValue: json(input.values),
          metadata: json({
            revision: draft.revision,
            ...(spotifyStage && { spotifyIdentityStage: spotifyStage }),
          }),
        },
      });
      return draft;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function updateDraft(
  id: string,
  valuesInput: unknown,
  actor: { id: string; email: string },
) {
  if (
    typeof valuesInput !== "object" ||
    !valuesInput ||
    Array.isArray(valuesInput) ||
    !Object.keys(valuesInput).length
  )
    throw new Error("Draft has no fields");
  const values = valuesInput as Record<string, unknown>;
  let spotifyProof: SpotifyIdentityProof | undefined;
  if (Object.hasOwn(values, spotifyIdentityField)) {
    const target = await db.adminDraft.findUnique({
      where: { id },
      select: { createdById: true, resourceKind: true, resourceKey: true },
    });
    if (!target || target.createdById !== actor.id) throw new Error("Draft not found");
    if (target.resourceKind === AdminResourceKind.ARTIST)
      spotifyProof = await verifySpotifyIdentityDraft(
        target.resourceKey,
        values[spotifyIdentityField],
        actor,
      );
  }
  return db.$transaction(
    async (tx) => {
      const draft = await tx.adminDraft.findUnique({
        where: { id },
        include: { queuedChanges: true },
      });
      if (!draft || draft.createdById !== actor.id) throw new Error("Draft not found");
      if (draft.queuedChanges.some((change) => change.status !== AdminChangeStatus.PENDING))
        throw new Error("Decided drafts cannot be edited");
      if (spotifyProof || draft.queuedChanges.some(isSpotifyIdentityChange))
        await lockSpotifyIdentityAdmin(tx, actor);
      const resource = await tx.adminResourceState.findUnique({
        where: {
          resourceKind_resourceKey: {
            resourceKind: draft.resourceKind,
            resourceKey: draft.resourceKey,
          },
        },
      });
      if ((resource?.revision ?? 0) !== draft.baseRevision)
        throw new Error(`Revision conflict: expected ${resource?.revision ?? 0}`);
      const before =
        resource?.values && typeof resource.values === "object" && !Array.isArray(resource.values)
          ? (resource.values as Record<string, unknown>)
          : {};
      await tx.adminChange.deleteMany({ where: { draftId: id } });
      const spotifyStage = await draftChanges(tx, draft, values, before, spotifyProof);
      const updated = await tx.adminDraft.update({
        where: { id },
        data: {
          values: json(values),
          validation: json({ valid: true, checkedAt: new Date().toISOString() }),
        },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "DRAFT_UPDATED",
          resourceKind: draft.resourceKind,
          resourceKey: draft.resourceKey,
          afterValue: json(values),
          metadata: json({
            draftId: id,
            ...(spotifyStage && { spotifyIdentityStage: spotifyStage }),
          }),
        },
      });
      return updated;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function deleteDraft(id: string, actor: { id: string; email: string }) {
  return db.$transaction(
    async (tx) => {
      const draft = await tx.adminDraft.findUnique({
        where: { id },
        include: { queuedChanges: true },
      });
      if (!draft || draft.createdById !== actor.id) throw new Error("Draft not found");
      if (draft.queuedChanges.some((change) => change.status !== AdminChangeStatus.PENDING))
        throw new Error("Decided drafts cannot be deleted");
      await tx.adminChange.deleteMany({ where: { draftId: id } });
      await tx.adminDraft.delete({ where: { id } });
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "DRAFT_DELETED",
          resourceKind: draft.resourceKind,
          resourceKey: draft.resourceKey,
          beforeValue: json(draft.values),
          metadata: json({ draftId: id }),
        },
      });
      return { deleted: true };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

async function finishReviewedDraft(tx: Prisma.TransactionClient, draftId: string) {
  const decisions = await tx.adminChange.findMany({
    where: { draftId },
    select: { status: true },
    distinct: ["status"],
  });
  const statuses = new Set(decisions.map(({ status }) => status));
  if (statuses.has(AdminChangeStatus.PENDING)) return;

  let status: AdminDraftStatus;
  if (statuses.has(AdminChangeStatus.CONFLICT)) status = AdminDraftStatus.CONFLICT;
  else if (!statuses.has(AdminChangeStatus.APPROVED)) status = AdminDraftStatus.REJECTED;
  else if (statuses.has(AdminChangeStatus.REJECTED)) status = AdminDraftStatus.PARTIALLY_APPLIED;
  else status = AdminDraftStatus.APPLIED;
  await tx.adminDraft.update({ where: { id: draftId }, data: { status } });
}

async function recordReviewConflict(
  tx: Prisma.TransactionClient,
  change: AdminChange,
  actor: { id: string; email: string },
  currentRevision: number,
  error: string,
  reason?: "CANONICAL_STATE_CHANGED",
) {
  const { id, draftId, resourceKind, resourceKey, baseRevision } = change;
  const status = AdminChangeStatus.CONFLICT;
  const updated = await tx.adminChange.updateMany({
    where: { id, status: AdminChangeStatus.PENDING },
    data: { status, decidedById: actor.id, decidedAt: new Date() },
  });
  if (updated.count !== 1) throw new Error("Change was decided concurrently");
  if (draftId) await finishReviewedDraft(tx, draftId);
  await tx.adminAuditEntry.create({
    data: {
      actorId: actor.id,
      actorLabel: actor.email,
      action: "CHANGE_CONFLICT",
      resourceKind,
      resourceKey,
      metadata: { changeId: id, baseRevision, currentRevision, ...(reason && { reason }) },
    },
  });
  return { conflict: { status, error } };
}

function storedSpotifyIdentityProof(change: AdminChange) {
  const evidence = change.sourceEvidence as {
    kind?: string;
    draftId?: string;
    artistId?: string;
    proof?: unknown;
    proofSha256?: string;
  } | null;
  if (
    evidence?.kind !== spotifyIdentityEvidenceKind ||
    !change.draftId ||
    change.parserRunId !== null ||
    evidence.draftId !== change.draftId
  )
    throw new Error("Spotify identity draft evidence is unavailable");
  const proof = parseReviewedSpotifyIdentityEvidence(evidence.proof);
  if (
    evidence.artistId !== proof.artistId ||
    evidence.proofSha256 !== reviewedSpotifyIdentityEvidenceSha256(proof) ||
    !isDeepStrictEqual(change.afterValue, { spotifyId: proof.spotifyId })
  )
    throw new Error("Spotify identity draft evidence no longer matches the change");
  return proof;
}

async function assertSpotifyIdentityStage(
  client: Pick<Prisma.TransactionClient, "adminDraft" | "adminAuditEntry">,
  change: AdminChange,
  proof: SpotifyIdentityProof,
) {
  const draft = change.draftId
    ? await client.adminDraft.findUnique({
        where: {
          id: change.draftId,
          resourceKind: change.resourceKind,
          resourceKey: change.resourceKey,
        },
        select: { createdById: true },
      })
    : null;
  const audits = draft
    ? await client.adminAuditEntry.findMany({
        where: {
          action: { in: ["DRAFT_SAVED", "DRAFT_UPDATED"] },
          actorId: draft.createdById,
          resourceKind: change.resourceKind,
          resourceKey: change.resourceKey,
          metadata: { path: ["spotifyIdentityStage", "changeId"], equals: change.id },
        },
        select: { metadata: true },
        take: 2,
      })
    : [];
  const metadata = audits[0]?.metadata as { spotifyIdentityStage?: unknown } | null;
  if (
    audits.length !== 1 ||
    !isDeepStrictEqual(metadata?.spotifyIdentityStage, spotifyIdentityStage(change, proof))
  )
    throw new CanonicalReviewConflict("The Spotify identity change does not match its draft audit");
}

async function verifySpotifyIdentityApproval(change: AdminChange, actor: AdminActor) {
  await requireSpotifyIdentityAdmin(db, actor);
  const proof = storedSpotifyIdentityProof(change);
  await assertSpotifyIdentityStage(db, change, proof);
  assertFreshReviewedSpotifyIdentityEvidence(proof);
  const { provider, ...proposal } = proof;
  const fresh = await prepareReviewedSpotifyIdentityEvidence(proposal);
  if (
    fresh.provider.id !== provider.id ||
    fresh.provider.type !== provider.type ||
    fresh.provider.name !== provider.name
  )
    throw new CanonicalReviewConflict(
      "The Spotify artist profile has changed since review was queued",
    );
  return { change, proof };
}

async function replaySpotifyIdentityDecision(
  tx: Prisma.TransactionClient,
  change: AdminChange,
  decision: "approve" | "reject",
  actor: AdminActor,
) {
  const approved = decision === "approve";
  const status = approved ? AdminChangeStatus.APPROVED : AdminChangeStatus.REJECTED;
  if (change.status !== status || change.decidedById !== actor.id)
    throw new Error("Change is no longer pending");
  const [receipt, duplicate] = await tx.adminAuditEntry.findMany({
    where: {
      action: approved ? "CHANGE_APPROVED" : "CHANGE_REJECTED",
      resourceKind: change.resourceKind,
      resourceKey: change.resourceKey,
      metadata: { path: ["changeId"], equals: change.id },
    },
    select: {
      id: true,
      actorId: true,
      beforeValue: true,
      afterValue: true,
      evidence: true,
      metadata: true,
    },
    take: 2,
  });
  const metadata = receipt?.metadata as { field?: string; artistPublication?: unknown } | null;
  const artistPublication = metadata?.artistPublication;
  if (
    !receipt ||
    duplicate ||
    receipt.actorId !== actor.id ||
    metadata?.field !== spotifyIdentityField ||
    (approved
      ? artistPublication !== "published" && artistPublication !== "unchanged"
      : artistPublication !== null) ||
    !isDeepStrictEqual(receipt.beforeValue, change.beforeValue) ||
    !isDeepStrictEqual(receipt.afterValue, change.afterValue) ||
    !isDeepStrictEqual(receipt.evidence, change.sourceEvidence)
  )
    throw new Error("Spotify identity decision receipt is unavailable");

  return {
    decided: {
      ...change,
      auditId: receipt.id,
      playlistPublication: null,
      artistPublication: artistPublication as "published" | "unchanged" | null,
      logoPublication: null,
      catalogPublicationId: null,
      playlistRefreshRequested: false,
    },
  };
}

async function publishReviewedResource(
  tx: Prisma.TransactionClient,
  change: AdminChange,
  decision: "approve" | "reject",
  spotifyProof?: SpotifyIdentityProof,
) {
  const approve = decision === "approve";
  if (approve && isSpotifyIdentityChange(change)) {
    if (!spotifyProof) throw new Error("Spotify identity verification is required");
    await assertSpotifyIdentityStage(tx, change, spotifyProof);
    const artistPublication = await publishReviewedSpotifyIdentity(tx, {
      artistId: spotifyProof.artistId,
      slug: change.resourceKey,
      before: change.beforeValue,
      proof: spotifyProof,
    });
    return { playlistPublication: null, artistPublication, logoPublication: null };
  }
  return {
    playlistPublication:
      approve && change.resourceKind === AdminResourceKind.PLAYLIST
        ? await publishAdminPlaylistChange(tx, change)
        : null,
    artistPublication:
      approve && change.resourceKind === AdminResourceKind.ARTIST
        ? await publishAdminArtistChange(tx, change)
        : null,
    logoPublication:
      approve && change.resourceKind === AdminResourceKind.ASSET
        ? await publishAdminLogoChange(tx, change)
        : null,
  };
}

export async function decideChange(
  id: string,
  decision: "approve" | "reject",
  actor: { id: string; email: string },
) {
  const pendingSpotifyChange =
    decision === "approve"
      ? await db.adminChange.findUnique({
          where: {
            id,
            resourceKind: AdminResourceKind.ARTIST,
            field: spotifyIdentityField,
            status: AdminChangeStatus.PENDING,
          },
        })
      : null;
  const spotifyApproval = pendingSpotifyChange
    ? await verifySpotifyIdentityApproval(pendingSpotifyChange, actor)
    : undefined;
  return db.$transaction(
    async (tx) => {
      const change = await tx.adminChange.findUnique({ where: { id } });
      if (!change) throw new Error("Change is no longer pending");
      const spotifyReview = isSpotifyIdentityChange(change);
      if (spotifyReview) {
        await lockSpotifyIdentityAdmin(tx, actor);
        if (change.status !== AdminChangeStatus.PENDING)
          return replaySpotifyIdentityDecision(tx, change, decision, actor);
        if (decision === "approve" && !isDeepStrictEqual(spotifyApproval?.change, change))
          throw new CanonicalReviewConflict(
            "The Spotify identity draft changed during verification",
          );
      } else if (change.status !== AdminChangeStatus.PENDING) {
        throw new Error("Change is no longer pending");
      }
      const resource = await tx.adminResourceState.findUnique({
        where: {
          resourceKind_resourceKey: {
            resourceKind: change.resourceKind,
            resourceKey: change.resourceKey,
          },
        },
      });
      const currentRevision = resource?.revision ?? 0;
      if (decision === "approve" && currentRevision !== change.baseRevision) {
        return recordReviewConflict(
          tx,
          change,
          actor,
          currentRevision,
          `Revision conflict: expected ${currentRevision}`,
        );
      }

      let publication: Awaited<ReturnType<typeof publishReviewedResource>>;
      try {
        publication = await publishReviewedResource(tx, change, decision, spotifyApproval?.proof);
      } catch (cause) {
        if (!(cause instanceof CanonicalReviewConflict)) throw cause;
        return recordReviewConflict(
          tx,
          change,
          actor,
          currentRevision,
          cause.message,
          "CANONICAL_STATE_CHANGED",
        );
      }
      const status =
        decision === "approve" ? AdminChangeStatus.APPROVED : AdminChangeStatus.REJECTED;
      const updated = await tx.adminChange.updateMany({
        where: { id, status: AdminChangeStatus.PENDING },
        data: { status, decidedById: actor.id, decidedAt: new Date() },
      });
      if (updated.count !== 1) throw new Error("Change was decided concurrently");
      const catalogFestival =
        change.resourceKind === AdminResourceKind.FESTIVAL
          ? true
          : change.resourceKind === AdminResourceKind.LINK
            ? Boolean(
                await tx.festival.findUnique({
                  where: { slug: change.resourceKey },
                  select: { id: true },
                }),
              )
            : false;
      const catalogPublication =
        decision === "approve" && catalogFestival
          ? await publishAdminFestivalChange(tx, { change, actorLabel: actor.email })
          : null;
      if (decision === "approve") {
        const existing =
          resource?.values && typeof resource.values === "object" && !Array.isArray(resource.values)
            ? (resource.values as Record<string, unknown>)
            : {};
        await tx.adminResourceState.upsert({
          where: {
            resourceKind_resourceKey: {
              resourceKind: change.resourceKind,
              resourceKey: change.resourceKey,
            },
          },
          create: {
            resourceKind: change.resourceKind,
            resourceKey: change.resourceKey,
            revision: currentRevision + 1,
            values: json({ ...existing, [change.field]: change.afterValue }),
          },
          update: {
            revision: { increment: 1 },
            values: json({ ...existing, [change.field]: change.afterValue }),
          },
        });
        if (change.draftId)
          await tx.adminChange.updateMany({
            where: { draftId: change.draftId, status: AdminChangeStatus.PENDING, NOT: { id } },
            data: { baseRevision: currentRevision + 1 },
          });
      }
      const refresh = change.parserRunId
        ? (change.sourceEvidence as { kind?: string; editionId?: string } | null)
        : null;
      // Proposals at the same revision and edition can share a review even if
      // re-observed on different runs. Canonical publication still checks each before-value.
      if (
        decision === "approve" &&
        refresh &&
        refresh.kind === "scoped-refresh" &&
        refresh.editionId
      ) {
        await tx.adminChange.updateMany({
          where: {
            resourceKind: change.resourceKind,
            resourceKey: change.resourceKey,
            status: AdminChangeStatus.PENDING,
            baseRevision: currentRevision,
            field: { not: change.field },
            parserRunId: { not: null },
            AND: [
              { sourceEvidence: { path: ["kind"], equals: "scoped-refresh" } },
              { sourceEvidence: { path: ["editionId"], equals: refresh.editionId } },
            ],
          },
          data: { baseRevision: currentRevision + 1 },
        });
      }
      if (change.draftId) {
        await finishReviewedDraft(tx, change.draftId);
      }
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: decision === "approve" ? "CHANGE_APPROVED" : "CHANGE_REJECTED",
          resourceKind: change.resourceKind,
          resourceKey: change.resourceKey,
          beforeValue: json(change.beforeValue),
          afterValue: json(change.afterValue),
          evidence: json(change.sourceEvidence),
          metadata: json({
            changeId: change.id,
            field: change.field,
            ...publication,
            catalogPublicationId: catalogPublication?.id ?? null,
            playlistRefreshRequested: catalogPublication?.playlistRefreshRequested ?? false,
          }),
        },
      });
      const decided = await tx.adminChange.findUniqueOrThrow({ where: { id } });
      return {
        decided: {
          ...decided,
          ...publication,
          ...(spotifyReview && { auditId: audit.id }),
          catalogPublicationId: catalogPublication?.id ?? null,
          playlistRefreshRequested: catalogPublication?.playlistRefreshRequested ?? false,
        },
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export class FestivalRefreshError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type RefreshActor = { id: string; email: string };

async function refreshSelectedRecipe(
  refreshId: string,
  sourceId: string,
  editionId: string,
  festival: Festival,
  actor: RefreshActor,
  revision: number,
  generation: number,
) {
  const reservation = await db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actor.id);
      const now = new Date();
      if (await readEarlyObservationPause(tx, sourceId, now)) return;
      const claim = await claimRefreshRecipeLease(tx, {
        sourceId,
        editionId,
        revision,
        generation,
        now,
        owner: randomUUID(),
        ttlMs: 30 * 60_000,
      });
      if (!claim) return;
      const run = await tx.adminParserRun.create({
        data: {
          festivalSlug: festival.slug,
          sourceId,
          adapter: `recipe ${revision} (generation ${generation})`,
          requestedById: actor.id,
          log: json([{ at: now.toISOString(), message: "Fetch started" }]),
        },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "FESTIVAL_REFRESHED",
          resourceKind: AdminResourceKind.FESTIVAL,
          resourceKey: festival.slug,
          metadata: json({
            refreshId,
            runId: run.id,
            sourceId,
            editionId,
            editionYear: festival.editionYear,
            revision,
            generation,
            attemptId: claim.pin.attemptId,
          }),
        },
      });
      return { claim, run };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  if (!reservation) return { status: "skipped" as const };
  const { claim, run } = reservation;
  const result = await executeDueRecipe(db, claim, {
    trigger: "MANUAL",
    sourceCommit: process.env.DEPLOYED_COMMIT ?? "local",
  }).catch(() => ({ status: "failed" as const }));
  const finishedAt = new Date();
  const queued = result.status === "reviewPending" || result.status === "partialReview" ? 1 : 0;
  const status =
    result.status === "failed"
      ? AdminRunStatus.FAILED
      : result.status === "deferred" || result.status === "partialReview"
        ? AdminRunStatus.PARTIAL
        : AdminRunStatus.SUCCEEDED;
  await db.adminParserRun.update({
    where: { id: run.id },
    data: {
      status,
      finishedAt,
      durationMs: finishedAt.getTime() - run.startedAt.getTime(),
      extracted: queued,
      message: `Recipe ${result.status} · ${queued} review(s) queued`,
      log: json([{ at: finishedAt.toISOString(), attemptId: claim.pin.attemptId, ...result }]),
    },
  });
  if (result.status === "deferred") return { status: "skipped" as const };
  if (result.status === "failed") return { status: "failed" as const, id: run.id };
  return { status: "checked" as const, id: run.id, queued, result: status };
}

async function refreshSource(
  refreshId: string,
  sourceId: string,
  editionId: string,
  festival: Festival,
  actor: RefreshActor,
  aliases: Awaited<ReturnType<typeof readAliases>>,
) {
  const owner = randomUUID();
  const [claim] = await claimDueSources(db, {
    owner,
    now: new Date(),
    limit: 1,
    ttlMs: 30 * 60_000,
    manualSource: { sourceId, editionId },
  });
  if (!claim) return { status: "skipped" as const };

  const lease = { ...claim, owner };
  let runId: string | undefined;
  let httpStatus: number | undefined;
  let stage: "pre_attempt_error" | "fetch_error" | "parser_error" | "post_attempt_error" =
    "pre_attempt_error";
  try {
    // The selected configuration may have changed between the query and claim.
    const row = await db.festivalSource.findUniqueOrThrow({
      where: { id: sourceId },
      include: { edition: { select: { festivalId: true, year: true } } },
    });
    if (row.updatedAt.getTime() !== claim.updatedAt.getTime() || row.editionId !== editionId)
      throw new Error("Source changed during refresh");
    const active = mapSource(row);
    const run = await db.adminParserRun.create({
      data: {
        festivalSlug: festival.slug,
        sourceId: active.id,
        adapter: active.strategies.join(","),
        requestedById: actor.id,
        log: json([{ at: new Date().toISOString(), message: "Fetch started" }]),
      },
    });
    runId = run.id;
    stage = "fetch_error";
    const { response, partialFailure } = await fetchSource(active);
    if (!response.ok) {
      httpStatus = response.status;
      throw new Error("Source HTTP failure");
    }
    const html = await response.text();
    stage = "parser_error";
    const candidate = extractFestivalCandidate(html, active, new Date().toISOString());
    const result = evaluateCandidate(festival, candidate, aliases);
    if (!candidate.evidence.length)
      throw new Error("Official source provided no supported evidence");
    if (candidate.observedEditionYears.some((year) => year !== active.editionYear))
      throw new Error("Official source returned another edition");
    const reviewReasons = [...result.reviewReasons];
    if (partialFailure) reviewReasons.push(partialFailure.error);
    const fields = {
      startDate: "Start date",
      endDate: "End date",
      city: "City",
      headliners: "Headliners",
      lineup: "Lineup",
      ticketsUrl: "Ticket URL",
      ticketStatus: "Ticket availability",
      status: "Status",
    } as const;
    const proposals = (Object.keys(fields) as (keyof typeof fields)[]).flatMap((field) => {
      const differences = result.changes.filter((item) => item.field === field);
      const evidence = candidate.evidence.filter((item) => item.field === field);
      if (!differences.length || !evidence.length) return [];
      const observedYears = candidate.fieldEditionYears?.[field] ?? candidate.observedEditionYears;
      if (!observedYears.includes(active.editionYear)) {
        reviewReasons.push(`${fields[field]} could not be verified for the selected edition.`);
        return [];
      }
      const afterValue =
        field === "lineup" || field === "headliners"
          ? [
              ...festival[field].filter(
                (name) => !differences.some((diff) => diff.before === name),
              ),
              ...differences.flatMap((diff) => (diff.after === undefined ? [] : [diff.after])),
            ]
          : differences[0].after;
      if (afterValue === undefined) return [];
      return [
        {
          field,
          beforeValue: festival[field] === undefined ? Prisma.JsonNull : json(festival[field]),
          afterValue: json(afterValue),
          confidence: 90,
          sourceEvidence: json({
            kind: "scoped-refresh",
            refreshId,
            editionId,
            editionYear: active.editionYear,
            evidence,
          }),
        },
      ];
    });
    assertAdminArtistReviewAllowed(
      festival.slug,
      proposals.map(({ field }) => field),
    );
    stage = "post_attempt_error";
    const saved = await db.$transaction(
      async (tx) => {
        const finishedAt = new Date();
        const bound = await tx.festivalEdition.findFirst({
          where: { id: editionId, year: active.editionYear, recordState: "CURRENT" },
          select: { id: true },
        });
        if (
          !bound ||
          !(await completeSourceLease(tx, {
            ...lease,
            now: finishedAt,
            outcome: partialFailure ? "fetch_error" : "success",
          }))
        )
          throw new Error("Source or edition changed before recording the refresh");
        const resourceKind = AdminResourceKind.FESTIVAL;
        const resourceKey = festival.slug;
        const resource = await tx.adminResourceState.findUnique({
          where: { resourceKind_resourceKey: { resourceKind, resourceKey } },
        });
        const baseRevision = resource?.revision ?? 0;
        let queued = 0;
        for (const proposal of proposals) {
          const duplicate = await tx.adminChange.findFirst({
            where: {
              resourceKind,
              resourceKey,
              field: proposal.field,
              baseRevision,
              status: "PENDING",
              beforeValue: { equals: proposal.beforeValue },
              afterValue: { equals: proposal.afterValue },
              parserRunId: { not: null },
              AND: [
                { sourceEvidence: { path: ["kind"], equals: "scoped-refresh" } },
                { sourceEvidence: { path: ["editionId"], equals: editionId } },
              ],
            },
          });
          if (duplicate) continue;
          await tx.adminChange.create({
            data: { ...proposal, resourceKind, resourceKey, baseRevision, parserRunId: run.id },
          });
          queued++;
        }
        const updated = await tx.adminParserRun.update({
          where: { id: run.id },
          data: {
            status: reviewReasons.length ? AdminRunStatus.PARTIAL : AdminRunStatus.SUCCEEDED,
            finishedAt,
            durationMs: finishedAt.getTime() - run.startedAt.getTime(),
            extracted: candidate.evidence.length,
            message: `${queued} change(s) queued`,
            log: json([
              { at: run.startedAt.toISOString(), message: "Fetch started" },
              {
                at: finishedAt.toISOString(),
                message: "Parse completed",
                reviewReasons,
                queued,
              },
            ]),
          },
        });
        await tx.adminAuditEntry.create({
          data: {
            actorId: actor.id,
            actorLabel: actor.email,
            action: "FESTIVAL_REFRESHED",
            resourceKind,
            resourceKey,
            metadata: json({
              runId: run.id,
              sourceId: active.id,
              editionYear: active.editionYear,
              queued,
            }),
          },
        });
        return { id: updated.id, queued, result: updated.status };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    return { status: "checked" as const, ...saved };
  } catch {
    if (runId) {
      const message = httpStatus === undefined ? stage : `Source returned HTTP ${httpStatus}`;
      await db.adminParserRun.update({
        where: { id: runId },
        data: {
          status: AdminRunStatus.FAILED,
          finishedAt: new Date(),
          message,
          log: json([{ at: new Date().toISOString(), message }]),
        },
      });
    }
    await completeSourceLease(db, { ...lease, now: new Date(), outcome: stage });
    return { status: "failed" as const, id: runId };
  } finally {
    await releaseOwnedSourceLease(db, lease);
  }
}

function readAliases() {
  return db.artist.findMany({ select: { id: true, slug: true, name: true, aliases: true } });
}

export async function refreshFestival(slug: string, actor: RefreshActor, editionYear?: number) {
  const editions = await db.festivalEdition.findMany({
    where: { festival: { slug }, year: editionYear, recordState: "CURRENT" },
    select: { id: true, year: true },
  });
  if (editions.length !== 1)
    throw new FestivalRefreshError("Select one current festival edition.", 404);
  const [edition] = editions;
  const sources = await db.festivalSource.findMany({
    where: {
      festivalSlug: slug,
      enabled: true,
      editionId: edition.id,
      editionYear: edition.year,
      configurationBackfilledAt: { not: null },
    },
    select: { id: true, recipeActivation: { select: { revision: true, generation: true } } },
    orderBy: { id: "asc" },
  });
  if (!sources.length)
    throw new FestivalRefreshError("No enabled sources are configured for this edition.", 409);
  const [catalog, aliases] = await Promise.all([readCatalog(), readAliases()]);
  const festival = catalog.festivals.find(
    (item) => item.slug === slug && item.editionYear === edition.year,
  );
  if (!festival)
    throw new FestivalRefreshError("The festival edition changed during refresh.", 409);
  const refreshId = randomUUID();
  const results = [];
  for (const { id, recipeActivation } of sources)
    results.push(
      recipeActivation?.revision != null
        ? await refreshSelectedRecipe(
            refreshId,
            id,
            edition.id,
            festival,
            actor,
            recipeActivation.revision,
            recipeActivation.generation,
          )
        : await refreshSource(refreshId, id, edition.id, festival, actor, aliases),
    );
  const checked = results.filter((result) => result.status === "checked");
  const failed = results.filter((result) => result.status === "failed");
  const skipped = results.length - checked.length - failed.length;
  if (!checked.length && !failed.length)
    throw new FestivalRefreshError("All sources are busy or waiting for their next retry.", 409);
  if (!checked.length)
    throw new FestivalRefreshError(
      "All attempted sources failed. See parser runs for details.",
      502,
    );
  const queued = checked.reduce((total, result) => total + result.queued, 0);
  const status =
    failed.length || skipped || checked.some((result) => result.result === "PARTIAL")
      ? "PARTIAL"
      : "SUCCEEDED";
  return {
    id: checked[0].id,
    status,
    editionYear: edition.year,
    checked: checked.length,
    failed: failed.length,
    skipped,
    queued,
    message: `${queued} change(s) queued · ${checked.length} checked · ${failed.length} failed · ${skipped} skipped`,
  };
}

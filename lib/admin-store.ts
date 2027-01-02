import {
  AdminRequestError,
  CanonicalReviewConflict,
  catalogueConflict,
  invalidValues,
} from "@/lib/admin-request-error";
import { logAdminFailure } from "@/lib/admin-responses";
import {
  preparePlaylistDraft,
  publishAdminPlaylistChange,
} from "@/lib/catalog/admin-playlist-publication";
import { prepareFestivalDraft } from "@/lib/catalog/admin-festival-draft";
import { prepareLogoDraft, publishAdminLogoChange } from "@/lib/catalog/admin-logo-publication";
import {
  prepareArtistDraft,
  publishAdminArtistChange,
} from "@/lib/catalog/admin-artist-publication";
import { proposalReviewerAllowed } from "@/lib/admin-policy";
import {
  type AdminChangeView,
  adminQueuePageSize,
  type AdminQueueQuery,
  adminQueueStart,
} from "@/lib/admin-queue";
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
import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { and } from "@prisma/orm-postgres/orm-client";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { claimRefreshRecipeLease } from "@/lib/ingestion/lease";
import { executeDueRecipe } from "@/lib/ingestion/recipes/due-worker";
import { readEarlyObservationPause } from "@/lib/ingestion/recipes/early-observation-receipt";
import { lockRecipeReviewAdministrator } from "@/lib/ingestion/recipes/review-preflight";
import { listSourceHealth } from "@/lib/ingestion/source-detail";
import type { Festival } from "@/lib/domain/festival";
import { database, type DatabaseReader, type EnumValue, type Row } from "@/lib/database";
import { jsonNull } from "@/lib/database-values";
import { db } from "@/lib/db";
import { releaseWaitingAlert } from "@/lib/catalog/admin-change-alerts";
import { publishAdminFestivalChange } from "@/lib/catalog/publication";
import { readCatalog } from "@/lib/catalog/repository";
import { within } from "@/lib/transaction-bridge";

const json = (value: unknown) => value as JsonValue;
type ResourceKind = EnumValue<"AdminResourceKind">;
const kind = (value: string) =>
  database.nativeEnums.public.AdminResourceKind.values.find((item) => item === value.toUpperCase());
const fieldsOf = (values: unknown) =>
  values && typeof values === "object" && !Array.isArray(values)
    ? (values as Record<string, unknown>)
    : {};
const spotifyIdentityEvidenceKind = "spotify-identity-draft";
type SpotifyIdentityProof = Awaited<ReturnType<typeof prepareReviewedSpotifyIdentityEvidence>>;
type AdminActor = { id: string; email: string };
type AdminChange = Row<"AdminChange">;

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

function isSpotifyIdentityChange(change: Pick<AdminChange, "resourceKind" | "field">) {
  return change.resourceKind === "ARTIST" && change.field === spotifyIdentityField;
}

async function requireSpotifyIdentityAdmin({ orm }: DatabaseReader, actor: AdminActor) {
  const user = await orm.public.User.where({ id: actor.id })
    .select("id", "email", "role", "passwordHash", "emailVerifiedAt")
    .first();
  if (user?.role !== "ADMIN" || user.email !== actor.email || !proposalReviewerAllowed(user))
    throw new AdminRequestError("forbidden", "Forbidden");
}

async function lockSpotifyIdentityAdmin(tx: DatabaseReader, actor: AdminActor) {
  await tx.orm.public.User.where({ id: actor.id }).forShare().select("id").first();
  await requireSpotifyIdentityAdmin(tx, actor);
}

async function verifySpotifyIdentityDraft(
  resourceKey: string,
  submitted: unknown,
  actor: AdminActor,
) {
  await requireSpotifyIdentityAdmin(database, actor);
  const proposal = parseReviewedSpotifyIdentityProposal(submitted);
  const artist = await database.orm.public.Artist.where({ slug: resourceKey }).select("id").first();
  if (artist?.id !== proposal.artistId) throw invalidValues("Select the exact canonical artist");
  return prepareReviewedSpotifyIdentityEvidence(proposal);
}

async function readChanges(view: AdminChangeView, requested: number) {
  const { AdminChange } = database.orm.public;
  const waiting = AdminChange.where({ status: "PENDING" });
  const selected = {
    pending: waiting,
    conflicts: AdminChange.where({ status: "CONFLICT" }),
    reviewed: AdminChange.where((change) => change.status.neq("PENDING")),
  }[view];
  const [{ total }, { pending }] = await Promise.all([
    selected.aggregate((row) => ({ total: row.count() })),
    waiting.aggregate((row) => ({ pending: row.count() })),
  ]);
  const start = adminQueueStart(requested, total);
  const rows = await selected
    .orderBy([(change) => change.createdAt.desc(), (change) => change.id.asc()])
    .offset(start)
    .limit(adminQueuePageSize)
    .all();
  return { rows, page: { start, total, pending } };
}

// Without a query the snapshot lists the pending changes and then the latest decided ones.
async function readChangeQueue(query?: AdminQueueQuery) {
  if (query) return readChanges(query.view, query.changes);
  const [pending, reviewed] = await Promise.all([
    readChanges("pending", 0),
    readChanges("reviewed", 0),
  ]);
  return { ...pending, rows: [...pending.rows, ...reviewed.rows] };
}

async function readSubmissions(requested: number) {
  const { FestivalSubmission } = database.orm.public;
  const [{ total }, { pending }] = await Promise.all([
    FestivalSubmission.aggregate((row) => ({ total: row.count() })),
    FestivalSubmission.where({ status: "PENDING" }).aggregate((row) => ({ pending: row.count() })),
  ]);
  const start = adminQueueStart(requested, total);
  const rows = await FestivalSubmission.include("audit", (audit) =>
    audit.orderBy((entry) => entry.createdAt.asc()),
  )
    // The status enum starts with PENDING, then APPROVED, so requests with open work come first.
    .orderBy([(row) => row.status.asc(), (row) => row.submittedAt.desc(), (row) => row.id.asc()])
    .offset(start)
    .limit(adminQueuePageSize)
    .all();
  return { rows, page: { start, total, pending } };
}

export async function resourceRevision(resourceKind: string, resourceKey: string) {
  const selected = kind(resourceKind);
  if (!selected || !resourceKey) return null;
  const resource = await database.orm.public.AdminResourceState.where({
    resourceKind: selected,
    resourceKey,
  })
    .select("revision")
    .first();
  return resource?.revision ?? 0;
}

export async function adminSnapshot(query?: AdminQueueQuery) {
  const { AdminAuditEntry, AdminDraft, AdminParserRun, AdminResourceState } = database.orm.public;
  const [drafts, resources, changes, runs, audit, submissions, sourceHealth] = await Promise.all([
    AdminDraft.orderBy((row) => row.updatedAt.desc())
      .limit(100)
      .all(),
    AdminResourceState.orderBy((row) => row.updatedAt.desc())
      .limit(100)
      .all(),
    readChangeQueue(query),
    AdminParserRun.orderBy((row) => row.startedAt.desc())
      .limit(100)
      .all(),
    AdminAuditEntry.orderBy((row) => row.createdAt.desc())
      .limit(200)
      .all(),
    readSubmissions(query?.submissions ?? 0),
    listSourceHealth(db),
  ]);
  return {
    drafts,
    resources,
    changes: changes.rows,
    runs,
    audit,
    submissions: submissions.rows,
    sourceHealth,
    queues: { changes: changes.page, submissions: submissions.page },
  };
}

export async function parserRunLog(id: string) {
  const run = await database.orm.public.AdminParserRun.where({ id })
    .select("id", "festivalSlug", "status", "startedAt", "finishedAt", "log")
    .first();
  if (!run) throw new AdminRequestError("not_found", "Parser run not found");
  return run;
}

export async function decideSubmission(
  reference: string,
  decision: "approve" | "reject",
  reviewNote: string,
  actor: { id: string; email: string },
) {
  return database.transaction(
    async (tx) => {
      const { FestivalSubmission, FestivalSubmissionAudit } = tx.orm.public;
      const submission = await FestivalSubmission.where({ publicReference: reference })
        .select("id", "status")
        .first();
      if (!submission || submission.status !== "PENDING")
        throw new AdminRequestError("already_decided", "Submission is not pending");
      const status = decision === "approve" ? "APPROVED" : "REJECTED";
      const changed = await FestivalSubmission.where({
        id: submission.id,
        status: "PENDING",
      }).updateAndCount({
        status,
        reviewedAt: new Date(),
        reviewedById: actor.id,
        reviewNote: reviewNote || null,
      });
      if (changed !== 1)
        throw new AdminRequestError("already_decided", "Submission was reviewed concurrently");
      await FestivalSubmissionAudit.create({
        submissionId: submission.id,
        actorId: actor.id,
        action: status,
        detail: { actor: actor.email, reviewNote: reviewNote || null },
      });
      return FestivalSubmission.where({ id: submission.id })
        .include("audit", (audit) => audit.orderBy((entry) => entry.createdAt.asc()))
        .firstOrThrow();
    },
    { isolationLevel: "Serializable" },
  );
}

async function draftChanges(
  tx: DatabaseReader,
  draft: { id: string; resourceKind: ResourceKind; resourceKey: string; baseRevision: number },
  values: Record<string, unknown>,
  before: Record<string, unknown>,
  spotifyProof?: SpotifyIdentityProof,
) {
  const { resourceKind, resourceKey, baseRevision } = draft;
  const artistValues = spotifyProof
    ? Object.fromEntries(Object.entries(values).filter(([field]) => field !== spotifyIdentityField))
    : values;
  const artistDraft =
    resourceKind === "ARTIST" ? await prepareArtistDraft(tx, resourceKey, artistValues) : null;
  const logoDraft =
    resourceKind === "ASSET" ? await prepareLogoDraft(tx, resourceKey, values) : null;
  const playlistDraft =
    resourceKind === "PLAYLIST" ? await preparePlaylistDraft(tx, resourceKey, values) : null;
  const festivalDraft =
    resourceKind === "FESTIVAL" || resourceKind === "LINK"
      ? await prepareFestivalDraft(tx, resourceKey, values)
      : null;
  if (resourceKind === "FESTIVAL" && !festivalDraft)
    throw invalidValues("Select an existing festival by its canonical slug");
  const changes =
    artistDraft?.changes ??
    logoDraft?.changes ??
    playlistDraft?.changes ??
    festivalDraft?.changes ??
    Object.entries(values).map(([field, afterValue]) => ({
      field,
      beforeValue: before[field] ?? null,
      afterValue: afterValue ?? null,
    }));
  const queuedChanges: {
    field: string;
    beforeValue: unknown;
    afterValue: unknown;
    evidence?: object;
  }[] = [...changes];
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
          : festivalDraft
            ? {
                kind: "festival-draft",
                editionId: festivalDraft.editionId,
                editionYear: festivalDraft.editionYear,
              }
            : {}),
  };
  const rows = queuedChanges.map(({ field, beforeValue, afterValue, evidence }) => ({
    field,
    resourceKind,
    resourceKey,
    baseRevision,
    beforeValue: beforeValue === null ? jsonNull : json(beforeValue),
    afterValue: afterValue === null ? jsonNull : json(afterValue),
    sourceEvidence:
      field === spotifyIdentityField && spotifyProof
        ? {
            kind: spotifyIdentityEvidenceKind,
            draftId: draft.id,
            artistId: spotifyProof.artistId,
            proof: spotifyProof,
            proofSha256: reviewedSpotifyIdentityEvidenceSha256(spotifyProof),
          }
        : json({ ...sourceEvidence, ...evidence }),
    confidence: 100,
    draftId: draft.id,
  }));
  const queued = await tx.orm.public.AdminChange.createAll(rows);
  if (!spotifyProof) return null;
  const spotifyChange = queued.find(({ field }) => field === spotifyIdentityField);
  if (!spotifyChange) throw new Error("Spotify identity draft could not be staged");
  return spotifyIdentityStage(spotifyChange, spotifyProof);
}

export async function saveDraft(
  input: { resourceKind: string; resourceKey: string; baseRevision: number; values: unknown },
  actor: { id: string; email: string },
) {
  const resourceKind = typeof input?.resourceKind === "string" && kind(input.resourceKind);
  if (
    !resourceKind ||
    typeof input.resourceKey !== "string" ||
    !input.resourceKey ||
    !Number.isInteger(input.baseRevision) ||
    typeof input.values !== "object" ||
    !input.values ||
    Array.isArray(input.values)
  )
    throw invalidValues("Invalid draft");
  const values = input.values as Record<string, unknown>;
  if (!Object.keys(values).length) throw invalidValues("Draft has no fields");
  const spotifyProof =
    resourceKind === "ARTIST" && Object.hasOwn(values, spotifyIdentityField)
      ? await verifySpotifyIdentityDraft(input.resourceKey, values[spotifyIdentityField], actor)
      : undefined;
  return database.transaction(
    async (tx) => {
      if (spotifyProof) await lockSpotifyIdentityAdmin(tx, actor);
      const { AdminAuditEntry, AdminDraft, AdminResourceState } = tx.orm.public;
      const scope = { resourceKind, resourceKey: input.resourceKey };
      const resource = await AdminResourceState.where(scope).first();
      const currentRevision = resource?.revision ?? 0;
      if (input.baseRevision !== currentRevision)
        throw new AdminRequestError(
          "revision_conflict",
          `Revision conflict: expected ${currentRevision}`,
        );
      const latestDraft = await AdminDraft.where(scope)
        .orderBy((draft) => draft.revision.desc())
        .select("revision")
        .first();
      // Pending and rejected drafts still occupy their draft revisions.
      const draftRevision = Math.max(currentRevision, latestDraft?.revision ?? 0) + 1;
      const draft = await AdminDraft.create({
        ...scope,
        baseRevision: currentRevision,
        revision: draftRevision,
        status: "QUEUED",
        values: json(values),
        validation: { valid: true, checkedAt: new Date().toISOString() },
        createdById: actor.id,
      });
      const before = fieldsOf(resource?.values);
      const spotifyStage = await draftChanges(tx, draft, values, before, spotifyProof);
      await AdminAuditEntry.create({
        ...scope,
        actorId: actor.id,
        actorLabel: actor.email,
        action: "DRAFT_SAVED",
        afterValue: json(input.values),
        metadata: json({
          revision: draft.revision,
          ...(spotifyStage && { spotifyIdentityStage: spotifyStage }),
        }),
      });
      return draft;
    },
    { isolationLevel: "Serializable" },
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
    throw invalidValues("Draft has no fields");
  const values = valuesInput as Record<string, unknown>;
  let spotifyProof: SpotifyIdentityProof | undefined;
  if (Object.hasOwn(values, spotifyIdentityField)) {
    const target = await database.orm.public.AdminDraft.where({ id })
      .select("createdById", "resourceKind", "resourceKey")
      .first();
    if (!target || target.createdById !== actor.id)
      throw new AdminRequestError("not_found", "Draft not found");
    if (target.resourceKind === "ARTIST")
      spotifyProof = await verifySpotifyIdentityDraft(
        target.resourceKey,
        values[spotifyIdentityField],
        actor,
      );
  }
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, AdminChange, AdminDraft, AdminResourceState } = tx.orm.public;
      const draft = await AdminDraft.where({ id }).include("queuedChanges").first();
      if (!draft || draft.createdById !== actor.id)
        throw new AdminRequestError("not_found", "Draft not found");
      if (draft.queuedChanges.some((change) => change.status !== "PENDING"))
        throw new AdminRequestError("already_decided", "Decided drafts cannot be edited");
      if (spotifyProof || draft.queuedChanges.some(isSpotifyIdentityChange))
        await lockSpotifyIdentityAdmin(tx, actor);
      const { resourceKind, resourceKey } = draft;
      const resource = await AdminResourceState.where({ resourceKind, resourceKey }).first();
      if ((resource?.revision ?? 0) !== draft.baseRevision)
        throw new AdminRequestError(
          "revision_conflict",
          `Revision conflict: expected ${resource?.revision ?? 0}`,
        );
      const before = fieldsOf(resource?.values);
      await AdminChange.where({ draftId: id }).deleteAll();
      const spotifyStage = await draftChanges(tx, draft, values, before, spotifyProof);
      const updated = await AdminDraft.where({ id }).updateFirst({
        values: json(values),
        validation: { valid: true, checkedAt: new Date().toISOString() },
      });
      await AdminAuditEntry.create({
        actorId: actor.id,
        actorLabel: actor.email,
        action: "DRAFT_UPDATED",
        resourceKind,
        resourceKey,
        afterValue: json(values),
        metadata: json({
          draftId: id,
          ...(spotifyStage && { spotifyIdentityStage: spotifyStage }),
        }),
      });
      return updated;
    },
    { isolationLevel: "Serializable" },
  );
}

export async function deleteDraft(id: string, actor: { id: string; email: string }) {
  return database.transaction(
    async (tx) => {
      const { AdminAuditEntry, AdminChange, AdminDraft } = tx.orm.public;
      const draft = await AdminDraft.where({ id }).include("queuedChanges").first();
      if (!draft || draft.createdById !== actor.id)
        throw new AdminRequestError("not_found", "Draft not found");
      if (draft.queuedChanges.some((change) => change.status !== "PENDING"))
        throw new AdminRequestError("already_decided", "Decided drafts cannot be deleted");
      await AdminChange.where({ draftId: id }).deleteAll();
      await AdminDraft.where({ id }).deleteAll();
      await AdminAuditEntry.create({
        actorId: actor.id,
        actorLabel: actor.email,
        action: "DRAFT_DELETED",
        resourceKind: draft.resourceKind,
        resourceKey: draft.resourceKey,
        beforeValue: draft.values,
        metadata: { draftId: id },
      });
      return { deleted: true };
    },
    { isolationLevel: "Serializable" },
  );
}

async function finishReviewedDraft(tx: DatabaseReader, draftId: string) {
  const { AdminChange, AdminDraft } = tx.orm.public;
  const decisions = await AdminChange.where({ draftId }).select("status").all();
  const statuses = new Set(decisions.map(({ status }) => status));
  if (statuses.has("PENDING")) return;

  let status: EnumValue<"AdminDraftStatus">;
  if (statuses.has("CONFLICT")) status = "CONFLICT";
  else if (!statuses.has("APPROVED")) status = "REJECTED";
  else if (statuses.has("REJECTED")) status = "PARTIALLY_APPLIED";
  else status = "APPLIED";
  await AdminDraft.where({ id: draftId }).updateAll({ status });
}

async function recordReviewConflict(
  tx: DatabaseReader,
  change: AdminChange,
  actor: { id: string; email: string },
  currentRevision: number,
  error: string,
  reason?: "CANONICAL_STATE_CHANGED",
) {
  const { id, draftId, resourceKind, resourceKey, baseRevision } = change;
  const { AdminAuditEntry, AdminChange } = tx.orm.public;
  const status = "CONFLICT";
  const updated = await AdminChange.where({ id, status: "PENDING" }).updateAndCount({
    status,
    decidedById: actor.id,
    decidedAt: new Date(),
  });
  if (updated !== 1)
    throw new AdminRequestError("already_decided", "Change was decided concurrently");
  await releaseWaitingAlert(tx, change);
  if (draftId) await finishReviewedDraft(tx, draftId);
  await AdminAuditEntry.create({
    actorId: actor.id,
    actorLabel: actor.email,
    action: "CHANGE_CONFLICT",
    resourceKind,
    resourceKey,
    metadata: { changeId: id, baseRevision, currentRevision, ...(reason && { reason }) },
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
    throw catalogueConflict("Spotify identity draft evidence is unavailable");
  const proof = parseReviewedSpotifyIdentityEvidence(evidence.proof);
  if (
    evidence.artistId !== proof.artistId ||
    evidence.proofSha256 !== reviewedSpotifyIdentityEvidenceSha256(proof) ||
    !isDeepStrictEqual(change.afterValue, { spotifyId: proof.spotifyId })
  )
    throw catalogueConflict("Spotify identity draft evidence no longer matches the change");
  return proof;
}

async function assertSpotifyIdentityStage(
  reader: DatabaseReader,
  change: AdminChange,
  proof: SpotifyIdentityProof,
) {
  const { AdminAuditEntry, AdminDraft } = reader.orm.public;
  const scope = { resourceKind: change.resourceKind, resourceKey: change.resourceKey };
  const draft = change.draftId
    ? await AdminDraft.where({ ...scope, id: change.draftId })
        .select("createdById")
        .first()
    : null;
  const audits = draft
    ? await AdminAuditEntry.where({ ...scope, actorId: draft.createdById })
        .where((entry) =>
          and(
            entry.action.in(["DRAFT_SAVED", "DRAFT_UPDATED"]),
            reader.raw
              .sql`${entry.metadata} #>> '{spotifyIdentityStage,changeId}' = ${change.id}`.returns(
              "pg/bool@1",
            ),
          ),
        )
        .select("metadata")
        .limit(2)
        .all()
    : [];
  const metadata = audits[0]?.metadata as { spotifyIdentityStage?: unknown } | null;
  if (
    audits.length !== 1 ||
    !isDeepStrictEqual(metadata?.spotifyIdentityStage, spotifyIdentityStage(change, proof))
  )
    throw new CanonicalReviewConflict("The Spotify identity change does not match its draft audit");
}

async function verifySpotifyIdentityApproval(change: AdminChange, actor: AdminActor) {
  await requireSpotifyIdentityAdmin(database, actor);
  const proof = storedSpotifyIdentityProof(change);
  await assertSpotifyIdentityStage(database, change, proof);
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
  tx: DatabaseReader,
  change: AdminChange,
  decision: "approve" | "reject",
  actor: AdminActor,
) {
  const approved = decision === "approve";
  const status = approved ? "APPROVED" : "REJECTED";
  if (change.status !== status || change.decidedById !== actor.id)
    throw new AdminRequestError("already_decided", "Change is no longer pending");
  const [receipt, duplicate] = await tx.orm.public.AdminAuditEntry.where({
    action: approved ? "CHANGE_APPROVED" : "CHANGE_REJECTED",
    resourceKind: change.resourceKind,
    resourceKey: change.resourceKey,
  })
    .where((entry) =>
      tx.raw.sql`${entry.metadata} ->> 'changeId' = ${change.id}`.returns("pg/bool@1"),
    )
    .select("id", "actorId", "beforeValue", "afterValue", "evidence", "metadata")
    .limit(2)
    .all();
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
    throw catalogueConflict("Spotify identity decision receipt is unavailable");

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
  tx: DatabaseReader,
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
      approve && change.resourceKind === "PLAYLIST"
        ? await publishAdminPlaylistChange(tx, change)
        : null,
    artistPublication:
      approve && change.resourceKind === "ARTIST"
        ? await publishAdminArtistChange(tx, change)
        : null,
    logoPublication:
      approve && change.resourceKind === "ASSET" ? await publishAdminLogoChange(tx, change) : null,
  };
}

export async function decideChange(
  id: string,
  decision: "approve" | "reject",
  actor: { id: string; email: string },
  correction = false,
) {
  const pendingSpotifyChange =
    decision === "approve"
      ? await database.orm.public.AdminChange.where({
          id,
          resourceKind: "ARTIST",
          field: spotifyIdentityField,
          status: "PENDING",
        }).first()
      : null;
  const spotifyApproval = pendingSpotifyChange
    ? await verifySpotifyIdentityApproval(pendingSpotifyChange, actor)
    : undefined;
  return db.$transaction(
    async (outer) => {
      // The publication of a festival change still needs version 7.
      const tx = await within(outer);
      const { AdminAuditEntry, AdminChange, AdminResourceState, Festival } = tx.orm.public;
      const change = await AdminChange.where({ id }).first();
      if (!change) throw new AdminRequestError("already_decided", "Change is no longer pending");
      const spotifyReview = isSpotifyIdentityChange(change);
      if (spotifyReview) {
        await lockSpotifyIdentityAdmin(tx, actor);
        if (change.status !== "PENDING")
          return replaySpotifyIdentityDecision(tx, change, decision, actor);
        if (decision === "approve" && !isDeepStrictEqual(spotifyApproval?.change, change))
          throw new CanonicalReviewConflict(
            "The Spotify identity draft changed during verification",
          );
      } else if (change.status !== "PENDING") {
        throw new AdminRequestError("already_decided", "Change is no longer pending");
      }
      const { resourceKind, resourceKey } = change;
      const resource = await AdminResourceState.where({ resourceKind, resourceKey }).first();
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

      const catalogFestival =
        resourceKind === "FESTIVAL" ||
        (resourceKind === "LINK" &&
          Boolean(await Festival.where({ slug: resourceKey }).select("id").first()));

      let publication: Awaited<ReturnType<typeof publishReviewedResource>>;
      let catalogPublication: Awaited<ReturnType<typeof publishAdminFestivalChange>> = null;
      try {
        publication = await publishReviewedResource(tx, change, decision, spotifyApproval?.proof);
        if (decision === "approve" && catalogFestival)
          catalogPublication = await publishAdminFestivalChange(await within(outer), {
            change,
            actorLabel: actor.email,
            correction,
          });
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
      if (!catalogPublication) await releaseWaitingAlert(tx, change);
      const status = decision === "approve" ? "APPROVED" : "REJECTED";
      const updated = await AdminChange.where({ id, status: "PENDING" }).updateAndCount({
        status,
        decidedById: actor.id,
        decidedAt: new Date(),
      });
      if (updated !== 1)
        throw new AdminRequestError("already_decided", "Change was decided concurrently");
      const nextRevision = currentRevision + 1;
      if (decision === "approve") {
        const next = {
          revision: nextRevision,
          values: json({ ...fieldsOf(resource?.values), [change.field]: change.afterValue }),
        };
        if (resource) await AdminResourceState.where({ resourceKind, resourceKey }).updateAll(next);
        else await AdminResourceState.create({ resourceKind, resourceKey, ...next });
        if (change.draftId)
          await AdminChange.where({ draftId: change.draftId, status: "PENDING" })
            .where((other) => other.id.neq(id))
            .updateAll({ baseRevision: nextRevision });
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
        await AdminChange.where({
          resourceKind,
          resourceKey,
          status: "PENDING",
          baseRevision: currentRevision,
        })
          .where((other) =>
            and(
              other.field.neq(change.field),
              other.parserRunId.isNotNull(),
              tx.raw.sql`${other.sourceEvidence} ->> 'kind' = 'scoped-refresh'
                AND ${other.sourceEvidence} ->> 'editionId' = ${refresh.editionId!}`.returns(
                "pg/bool@1",
              ),
            ),
          )
          .updateAll({ baseRevision: nextRevision });
      }
      if (change.draftId) {
        await finishReviewedDraft(tx, change.draftId);
      }
      const audit = await AdminAuditEntry.create({
        actorId: actor.id,
        actorLabel: actor.email,
        action: decision === "approve" ? "CHANGE_APPROVED" : "CHANGE_REJECTED",
        resourceKind,
        resourceKey,
        beforeValue: change.beforeValue,
        afterValue: change.afterValue,
        evidence: change.sourceEvidence,
        metadata: json({
          changeId: change.id,
          field: change.field,
          ...(decision === "approve" && correction && { correction }),
          ...publication,
          catalogPublicationId: catalogPublication?.id ?? null,
          playlistRefreshRequested: catalogPublication?.playlistRefreshRequested ?? false,
        }),
      });
      const decided = await AdminChange.where({ id }).firstOrThrow();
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
    { isolationLevel: "Serializable" },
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
          log: [{ at: now.toISOString(), message: "Fetch started" }],
        },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorId: actor.id,
          actorLabel: actor.email,
          action: "FESTIVAL_REFRESHED",
          resourceKind: "FESTIVAL",
          resourceKey: festival.slug,
          metadata: {
            refreshId,
            runId: run.id,
            sourceId,
            editionId,
            editionYear: festival.editionYear,
            revision,
            generation,
            attemptId: claim.pin.attemptId,
          },
        },
      });
      return { claim, run };
    },
    { isolationLevel: "RepeatableRead" },
  );
  if (!reservation) return { status: "skipped" as const };
  const { claim, run } = reservation;
  const result = await executeDueRecipe(db, claim, {
    trigger: "MANUAL",
    sourceCommit: process.env.DEPLOYED_COMMIT ?? "local",
  }).catch((cause: unknown) => {
    logAdminFailure(cause, "festival.refresh-source");
    return { status: "failed" as const };
  });
  const finishedAt = new Date();
  const queued = result.status === "reviewPending" ? 1 : 0;
  const status =
    result.status === "failed" ? "FAILED" : result.status === "deferred" ? "PARTIAL" : "SUCCEEDED";
  await database.orm.public.AdminParserRun.where({ id: run.id }).updateAll({
    status,
    finishedAt,
    durationMs: finishedAt.getTime() - run.startedAt.getTime(),
    extracted: queued,
    message: `Recipe ${result.status} · ${queued} review(s) queued`,
    log: json([{ at: finishedAt.toISOString(), attemptId: claim.pin.attemptId, ...result }]),
  });
  if (result.status === "deferred") return { status: "skipped" as const };
  if (result.status === "failed") return { status: "failed" as const, id: run.id };
  return { status: "checked" as const, id: run.id, queued, result: status };
}

export async function refreshFestival(slug: string, actor: RefreshActor, editionYear?: number) {
  const { FestivalEdition, FestivalSource } = database.orm.public;
  const ofYear = editionYear === undefined ? {} : { year: editionYear };
  const editions = await FestivalEdition.where({ recordState: "CURRENT", ...ofYear })
    .where((edition) => edition.festival.some({ slug }))
    .select("id", "year")
    .all();
  if (editions.length !== 1)
    throw new FestivalRefreshError("Select one current festival edition.", 404);
  const [edition] = editions;
  const sources = await FestivalSource.where({
    festivalSlug: slug,
    enabled: true,
    editionId: edition.id,
    editionYear: edition.year,
  })
    .where((source) => source.configurationBackfilledAt.isNotNull())
    .orderBy((source) => source.id.asc())
    .select("id")
    .include("recipeActivation", (activation) => activation.select("revision", "generation"))
    .all();
  if (!sources.length)
    throw new FestivalRefreshError("No enabled sources are configured for this edition.", 409);
  const runnable = sources.flatMap(({ id, recipeActivation }) =>
    recipeActivation?.revision == null
      ? []
      : [{ id, revision: recipeActivation.revision, generation: recipeActivation.generation }],
  );
  const unconfigured = sources.length - runnable.length;
  if (!runnable.length)
    throw new FestivalRefreshError("No enabled source of this edition has a selected recipe.", 409);
  const catalog = await readCatalog();
  const festival = catalog.festivals.find(
    (item) => item.slug === slug && item.editionYear === edition.year,
  );
  if (!festival)
    throw new FestivalRefreshError("The festival edition changed during refresh.", 409);
  const refreshId = randomUUID();
  const results = [];
  for (const { id, revision, generation } of runnable)
    results.push(
      await refreshSelectedRecipe(refreshId, id, edition.id, festival, actor, revision, generation),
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
    failed.length ||
    skipped ||
    unconfigured ||
    checked.some((result) => result.result === "PARTIAL")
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
    message:
      `${queued} change(s) queued · ${checked.length} checked · ${failed.length} failed · ` +
      `${skipped} skipped · ${unconfigured} without a selected recipe`,
  };
}

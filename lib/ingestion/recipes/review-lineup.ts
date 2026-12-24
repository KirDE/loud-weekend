import { PROGRAM_TRANSACTION_MS } from "../program-budgets.ts";
import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import {
  createReviewedLineupArtists,
  publishReviewedLineupAdditions,
} from "../../catalog/publication.ts";
import { RECIPE_WORKER_LABEL } from "./capture-store.ts";
import { RecipeNotApplicableError, requireRecipeAdministrator } from "./drafts.ts";
import type { LineupReviewEvent } from "./import-event.ts";
import {
  projectLineupEventProof,
  readLineupEventBinding,
  readLineupEventDecision,
  readLineupEventRejection,
  requireLineupEventOperator,
  type LineupEventStamp,
  type NewLineupCredit,
} from "./review-lineup-event.ts";
import {
  finalLineupBlocksAdditions,
  hasRosterOnlyIdentityProof,
  MAX_ROSTER_PROOF_ARTISTS,
  planLineupReview,
  proposePartialLineupArtists,
  prepareLineupReview,
  scopedLineupOrderEvidence,
  type ScopedLineupReviewPolicy,
} from "./review-lineup-plan.ts";
import { lockLinkedRecipeIdentities, readLinkedRecipeIdentities } from "./review-identities.ts";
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
import { readSealedLineupBinding } from "./sealed-lineup-binding.ts";
import { readSealedRecipeManifest } from "./sealed-replay.ts";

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
      draft: { select: { editionId: true, binding: true, recipe: true, revision: true } },
      pin: { select: { generation: true } },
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
  if (!manifest || manifest.documents.length !== 1) return false;
  const [document] = manifest.documents;
  const profile =
    manifest.version === 3 && !run.pin
      ? null
      : await readSealedLineupBinding(
          tx,
          run.sourceId,
          run.draft,
          run.pin?.generation ?? 0,
          manifest,
        );
  return (
    !!profile &&
    profile.coverage === order.coverage &&
    profile.binding.editionYear === evidence.expectedYear &&
    profile.binding.origin + profile.binding.entryPath === order.sourceUrl &&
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

type LineupIntent = z.infer<typeof lineupDecisionIntent>;
type CompletedLineupCandidate = Extract<
  Awaited<ReturnType<typeof lockCompletedRecipeCandidate>>,
  { status: "applicationMatch" }
>;
type LineupPlan = Extract<ReturnType<typeof planLineupReview>, { status: "planned" }>;
type LinkedIdentities = Awaited<ReturnType<typeof readLinkedRecipeIdentities>>;
type GlobalArtists = Awaited<ReturnType<typeof readRosterIdentityIndex>>;

const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });
const approved = (auditId: string, publicationId: string | null) => ({
  status: "approved" as const,
  auditId,
  publicationId,
});
const transaction = {
  isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  timeout: PROGRAM_TRANSACTION_MS,
};

async function readLineupPlan(
  tx: Prisma.TransactionClient,
  match: CompletedLineupCandidate,
  artists: LineupIntent["artists"],
  established?: {
    globalArtists: GlobalArtists;
    identities: LinkedIdentities;
    pendingNames?: string[];
    createdArtistIds?: ReadonlySet<string>;
  },
) {
  const {
    attempt,
    baseline,
    observationPreview,
    festivalSlug,
    preview,
    reviewScope,
    lineupCoverage,
  } = match;
  const { batch } = observationPreview;
  const prepared = prepareLineupReview(batch, artists, established?.pendingNames);
  if (prepared.status === "blocked") return prepared;

  const identities =
    established?.identities ?? (await lockLinkedRecipeIdentities(tx, prepared.ids));
  let policy: ScopedLineupReviewPolicy | undefined;
  if (reviewScope) {
    const globalArtists = established?.globalArtists ?? (await readRosterIdentityIndex(tx));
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
        coverage: lineupCoverage,
        createdArtistIds: established?.createdArtistIds,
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
  const rosterOnly = artists.filter(({ identitySha256 }) => identitySha256 === null);
  if (
    !policy &&
    rosterOnly.length &&
    !hasRosterOnlyIdentityProof(rosterOnly, await readRosterIdentityIndex(tx))
  )
    return blocked("rosterIdentityNotEstablished");
  if (!policy && plan.additions.length) {
    const edition = await readLineupFinality(tx, attempt.editionId);
    if (finalLineupBlocksAdditions({ ...baseline, ...edition }))
      return blocked("finalLineupRequiresReview");
  }
  return plan;
}

async function applyLineupPlan(
  tx: Prisma.TransactionClient,
  actorId: string,
  match: CompletedLineupCandidate,
  intent: LineupIntent,
  plan: LineupPlan,
  lineupEvent?: LineupEventStamp,
  created?: Awaited<ReturnType<typeof createReviewedLineupArtists>>,
) {
  const {
    candidateId,
    attempt,
    baseline,
    checkedAt,
    observationPreview,
    festivalSlug,
    preview,
    reviewScope,
  } = match;
  const { batch } = observationPreview;
  const { additions, resolved } = plan;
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
    ...(match.lineupCoverage && { lineupCoverage: match.lineupCoverage }),
    ...(plan.scopedLineupOrder && { scopedLineupOrder: plan.scopedLineupOrder }),
    ...(lineupEvent && { lineupEvent }),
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
            effects: { created },
          }),
        });
  if (lineupEvent && additions.length && !publication)
    throw new RecipeNotApplicableError("Lineup event addition did not create its publication");
  return recordRecipeApproval(tx, {
    candidateId,
    actorId,
    checkedAt,
    publicationId: publication?.id ?? null,
    action: lineupApprovalAction,
    metadata: { intent, ...evidence },
  });
}

/** Apply only explicitly mapped, sealed additive billings. No identity is inferred or created. */
export function approveRecipeLineup(
  db: PrismaClient,
  input: z.input<typeof lineupDecisionIntent> & { candidateId: string; actorId: string },
) {
  const { candidateId, actorId, ...rawIntent } = input;
  const intent = lineupDecisionIntent.parse(rawIntent);
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const previous = await readRecipeApproval(tx, candidateId);
    if (previous.status !== "missing") {
      return previous.status === "approved" &&
        previous.actorId === actorId &&
        isDeepStrictEqual(previous.intent, intent)
        ? approved(previous.auditId, previous.publicationId)
        : blocked("decisionConflict");
    }
    const match = await lockCompletedRecipeCandidate(tx, { candidateId, actorId, ...intent });
    if (match.status !== "applicationMatch") return match;
    const plan = await readLineupPlan(tx, match, intent.artists);
    return plan.status === "blocked" ? plan : applyLineupPlan(tx, actorId, match, intent, plan);
  }, transaction);
}

async function resolveEventLineupIntent(
  tx: Prisma.TransactionClient,
  { preview, captureId, manifestSha256, lineupCoverage }: CompletedLineupCandidate,
) {
  const lineup = preview.observations.lineup;
  if (!lineup) return blocked("unsupportedClaims");
  const globalArtists = await readRosterIdentityIndex(tx);
  if (globalArtists.length > MAX_ROSTER_PROOF_ARTISTS)
    return blocked("rosterIdentityNotEstablished");

  const lookup = artistAliasIndex(globalArtists, { orthography: true });
  const selections: { billingText: string; artistId: string }[] = [];
  const pendingNames: string[] = [];
  for (const billingText of lineup.value) {
    const owners = lookup(billingText);
    if (owners.length === 1) {
      selections.push({ billingText, artistId: owners[0].id });
      continue;
    }
    if (lineupCoverage !== "partial" || owners.length)
      return blocked("rosterIdentityNotEstablished");
    pendingNames.push(billingText);
  }
  const newArtists = proposePartialLineupArtists(lineup, pendingNames, globalArtists);
  if (!newArtists) return blocked("rosterIdentityNotEstablished");
  const ids = [...new Set(selections.map(({ artistId }) => artistId))];
  if ((!ids.length && !newArtists.length) || ids.length !== selections.length)
    return blocked("intentMismatch");
  const identities = ids.length ? await lockLinkedRecipeIdentities(tx, ids) : [];
  const digests = new Map(identities.map(({ id, identitySha256 }) => [id, identitySha256]));
  const intent = lineupDecisionIntent.safeParse({
    captureId,
    manifestSha256,
    artists: selections.map((entry) => ({
      ...entry,
      identitySha256: digests.get(entry.artistId) ?? null,
    })),
  });
  return intent.success
    ? { status: "resolved" as const, intent: intent.data, globalArtists, identities, newArtists }
    : !ids.length && newArtists.length
      ? {
          status: "resolved" as const,
          intent: { captureId, manifestSha256, artists: [] } satisfies LineupIntent,
          globalArtists,
          identities,
          newArtists,
        }
      : blocked("intentMismatch");
}

type LineupEventCommand = { actorId: string; event: LineupReviewEvent } & (
  { operation: "inspectLineupEvent" } | { operation: "approveLineupEvent"; proofSha256: string }
);

/** The same locked evidence supplies the inspection proof and any subsequent approval. */
export function reviewRecipeLineupEvent(db: PrismaClient, command: LineupEventCommand) {
  const { actorId, event } = command;
  const { candidateId } = event;
  requireLineupEventOperator(actorId);
  return db.$transaction(async (tx) => {
    await lockRecipeReviewAdministrator(tx, actorId);
    const binding = await readLineupEventBinding(tx, event);
    if (!binding) return blocked("eventMismatch");

    const previous = await readRecipeApproval(tx, candidateId);
    if (previous.status !== "missing") {
      if (previous.status !== "approved") return blocked("decisionConflict");
      const decision = await readLineupEventDecision(tx, event, binding, previous);
      if (!decision) return blocked("decisionConflict");
      const { decisionSource } = decision;
      if (decisionSource === "administrator") {
        return command.operation === "approveLineupEvent"
          ? blocked("attemptNotCurrent")
          : { ...approved(previous.auditId, previous.publicationId), decisionSource };
      }
      if (
        previous.actorId !== actorId ||
        (command.operation === "approveLineupEvent" && decision.proofSha256 !== command.proofSha256)
      ) {
        return blocked("decisionConflict");
      }
      return { ...approved(previous.auditId, previous.publicationId), decisionSource };
    }
    const rejection = await readLineupEventRejection(tx, event, binding);
    if (rejection)
      return blocked(rejection === "verified" ? "attemptNotCurrent" : "decisionConflict");

    const { captureId, manifestSha256, completedAt, decisionBinding } = binding;
    const match = await lockCompletedRecipeCandidate(tx, {
      candidateId,
      actorId,
      captureId,
      manifestSha256,
    });
    if (match.status !== "applicationMatch") return blocked(match.reason);
    if (
      match.reviewScope !== "scopedLineupAdditions" ||
      match.lineupCoverage !== binding.coverage ||
      match.completedAt !== completedAt ||
      match.attempt.id !== event.attemptId ||
      match.attempt.sourceId !== event.sourceId ||
      match.attempt.editionId !== decisionBinding.editionId ||
      match.attempt.revision !== decisionBinding.revision ||
      match.attempt.generation !== decisionBinding.generation
    ) {
      return blocked("eventMismatch");
    }

    const resolved = await resolveEventLineupIntent(tx, match);
    if (resolved.status === "blocked") return resolved;
    const { intent, newArtists } = resolved;
    const pendingNames = newArtists.map(({ billingText }) => billingText);
    const plan = await readLineupPlan(tx, match, intent.artists, { ...resolved, pendingNames });
    if (plan.status === "blocked") return plan;
    const added = new Set(plan.additions);
    const newByName = new Map(newArtists.map((row) => [row.billingText, row]));
    const selected = new Map(intent.artists.map((row) => [row.billingText, row]));
    const lineup = match.preview.observations.lineup!;
    const additions = lineup.value.flatMap<LineupEventStamp["additions"][number] | NewLineupCredit>(
      (billingText) => {
        const proposed = newByName.get(billingText);
        if (proposed) return [proposed];
        const artistId = selected.get(billingText)?.artistId;
        return artistId && added.has(artistId) ? [{ artistId, billingText }] : [];
      },
    );
    const proof = projectLineupEventProof(event, binding, intent, additions);
    if (command.operation === "inspectLineupEvent") {
      return { status: "ready" as const, binding: decisionBinding, proof };
    }
    if (proof.proofSha256 !== command.proofSha256) return blocked("lineupProofChanged");
    let appliedIntent = intent;
    let appliedPlan = plan;
    let creation: Awaited<ReturnType<typeof createReviewedLineupArtists>> | undefined;
    if (newArtists.length) {
      // Reusing the canonical resolver rechecks the zero-owner and slug conditions.
      // Throw on any later inconsistency so no identity outlives a failed decision.
      creation = await createReviewedLineupArtists(tx, pendingNames, lineup.evidence.observedAt);
      const { artists: created } = creation;
      const createdArtistIds = new Set(created.map(({ id }) => id));
      created.forEach(({ id }, index) => {
        const billingText = pendingNames[index];
        selected.set(billingText, { artistId: id, billingText, identitySha256: null });
      });
      appliedIntent = lineupDecisionIntent.parse({
        ...intent,
        artists: lineup.value.map((billingText) => selected.get(billingText)),
      });
      const ready = await readLineupPlan(tx, match, appliedIntent.artists, {
        identities: resolved.identities,
        globalArtists: [...resolved.globalArtists, ...created],
        createdArtistIds,
      });
      const expectedOrder = additions.map(({ billingText }) => selected.get(billingText)?.artistId);
      if (ready.status !== "planned" || !isDeepStrictEqual(ready.additions, expectedOrder))
        throw new RecipeNotApplicableError("Reviewed lineup changed during artist creation");
      appliedPlan = ready;
    }
    const result = await applyLineupPlan(
      tx,
      actorId,
      match,
      appliedIntent,
      appliedPlan,
      {
        eventId: event.eventId,
        completedAt,
        proofSha256: proof.proofSha256,
        additions: appliedPlan.additions.map((artistId) => {
          const credit = appliedIntent.artists.find((row) => row.artistId === artistId)!;
          return { artistId, billingText: credit.billingText };
        }),
        ...(newArtists.length && { newArtists }),
      },
      creation,
    );
    if (result.status !== "approved" && newArtists.length)
      throw new RecipeNotApplicableError("Reviewed lineup did not publish its new artists");
    return result.status === "approved"
      ? { ...result, decisionSource: "lineupEvent" as const }
      : result;
  }, transaction);
}

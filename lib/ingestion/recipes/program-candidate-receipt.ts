import { isDeepStrictEqual } from "node:util";
import type { DatabaseReader } from "../../database.ts";
import { listValues } from "../../database-values.ts";
import { z } from "zod";
import { OPERATOR_ID } from "../../admin-operator-identity.ts";
import { editionFactKinds } from "../edition-facts.ts";
import { candidateRosterLimit, pageRosterEffects } from "../import-event-transport.mjs";
import { captureTimestamp } from "./capture.ts";
import { dateReviewIntent } from "./review-date-plan.ts";
import {
  matchesRecipeStagingAudit,
  matchesRosterFields,
  programCandidateApprovalAction,
  readStagedRecipeDecisionCandidate,
  recipeCandidateLineage,
  recipeReviewPublicationKey,
} from "./review-receipt.ts";
import { MAX_FIELD_VALUES } from "./schema.ts";

const receipt = z.strictObject({
  version: z.literal(1),
  intent: dateReviewIntent,
  attemptPinId: z.uuidv4(),
  publicationId: z.string().min(1).nullable(),
  camping: z.literal(true).optional(),
  editionFacts: z.enum(editionFactKinds).exclude(["camping"]).optional(),
  effects: z
    .array(z.enum(["appendRoster", "createUnresolvedArtists"]))
    .min(1)
    .max(2)
    .optional(),
  reviewedAt: captureTimestamp,
  completedAt: captureTimestamp,
  eventId: z.hash("sha256").optional(),
  createdArtists: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(MAX_FIELD_VALUES)
    .optional(),
  roster: z
    .array(
      z.strictObject({
        field: z.enum(["headliners", "lineup"]),
        artistIds: z.array(z.string().min(1).max(128)).min(1).max(candidateRosterLimit),
      }),
    )
    .min(1)
    .max(2)
    .optional(),
});

export async function readProgramCandidateApproval(tx: DatabaseReader, candidateId: string) {
  const { AdminAuditEntry, CatalogPublication } = tx.orm.public;
  const [audit, duplicate] = await AdminAuditEntry.where({
    action: programCandidateApprovalAction,
    target: candidateId,
  })
    .select("id", "actorId", "actorLabel", "metadata")
    .limit(2)
    .all();
  if (!audit) return { status: "missing" as const };
  const parsed = receipt.safeParse(audit.metadata);
  const candidate = await readStagedRecipeDecisionCandidate(tx, candidateId);
  const lineage = recipeCandidateLineage(candidate);
  if (
    !parsed.success ||
    duplicate ||
    !candidate ||
    !lineage ||
    !audit.actorId ||
    audit.actorLabel !== "administrator" ||
    candidate.reviewState !== (parsed.data.publicationId ? "PUBLISHED" : "APPROVED") ||
    candidate.publishable ||
    candidate.reviewActor !== audit.actorId ||
    candidate.reviewedAt?.toISOString() !== parsed.data.reviewedAt ||
    (candidate.publishedAt?.toISOString() ?? null) !==
      (parsed.data.publicationId ? parsed.data.reviewedAt : null) ||
    candidate.attempt.endedAt.toISOString() > parsed.data.completedAt ||
    parsed.data.completedAt > parsed.data.reviewedAt ||
    lineage.captureId !== parsed.data.intent.captureId ||
    lineage.manifestSha256 !== parsed.data.intent.manifestSha256 ||
    lineage.attemptPinId !== parsed.data.attemptPinId ||
    !(await matchesRecipeStagingAudit(tx, candidateId, lineage))
  )
    return { status: "invalid" as const };
  const stored = await CatalogPublication.where({
    sourceId: recipeReviewPublicationKey(candidateId),
  })
    .select("id", "source", "fields", "affectedArtistIds", "evidence")
    .first();
  const publication = stored && {
    ...stored,
    fields: listValues(stored.fields),
    affectedArtistIds: listValues(stored.affectedArtistIds),
  };
  const { roster, createdArtists, publicationId, eventId, intent, effects } = parsed.data;
  const editionFacts = parsed.data.camping ? ("camping" as const) : parsed.data.editionFacts;
  if (
    editionFacts &&
    (roster ||
      createdArtists ||
      !eventId ||
      audit.actorId !== OPERATOR_ID ||
      (publication &&
        (!isDeepStrictEqual(publication.fields, [editionFacts]) ||
          publication.affectedArtistIds.length ||
          !publication.evidence ||
          typeof publication.evidence !== "object" ||
          !("intent" in publication.evidence) ||
          !isDeepStrictEqual(publication.evidence.intent, intent))))
  )
    return { status: "invalid" as const };
  if (
    publicationId === null
      ? !editionFacts || publication
      : publication?.id !== publicationId || publication.source !== "INGESTION"
  )
    return { status: "invalid" as const };
  const proof = publication?.evidence;
  const mapping =
    proof && typeof proof === "object" && "createdArtists" in proof
      ? proof.createdArtists
      : undefined;
  if (!isDeepStrictEqual(mapping, createdArtists)) return { status: "invalid" as const };
  if (effects) {
    if (
      !roster ||
      !isDeepStrictEqual(effects, pageRosterEffects(Boolean(createdArtists))) ||
      !proof ||
      typeof proof !== "object" ||
      !("effects" in proof) ||
      !isDeepStrictEqual(proof.effects, effects) ||
      !("intent" in proof) ||
      !isDeepStrictEqual(proof.intent, intent) ||
      !("event" in proof) ||
      !proof.event ||
      typeof proof.event !== "object" ||
      !("eventId" in proof.event) ||
      proof.event.eventId !== eventId ||
      !("decision" in proof.event) ||
      proof.event.decision !== "pageRosterAdditions"
    )
      return { status: "invalid" as const };
  }
  if (createdArtists) {
    if (
      !roster ||
      (!effects && (roster.length !== 1 || roster[0].field !== "lineup")) ||
      !isDeepStrictEqual(
        roster
          .flatMap(({ artistIds }) => artistIds)
          .filter((id) => createdArtists.some((artist) => artist.id === id)),
        createdArtists.map(({ id }) => id),
      )
    )
      return { status: "invalid" as const };
  }
  if (
    roster &&
    (!publication ||
      audit.actorId !== OPERATOR_ID ||
      !parsed.data.eventId ||
      !matchesRosterFields(
        publication.fields,
        roster.map(({ field }) => field),
      ) ||
      !isDeepStrictEqual(
        publication.affectedArtistIds,
        roster.flatMap(({ artistIds }) => artistIds).sort(),
      ))
  )
    return { status: "invalid" as const };
  return {
    status: "approved" as const,
    ...(roster && { roster }),
    ...(effects && { effects }),
    ...(editionFacts && { editionFacts }),
    auditId: audit.id,
    actorId: audit.actorId,
    intent: parsed.data.intent,
    reviewedAt: parsed.data.reviewedAt,
    completedAt: parsed.data.completedAt,
    attemptPinId: parsed.data.attemptPinId,
    ...(parsed.data.eventId && { eventId: parsed.data.eventId }),
    publicationId,
  };
}

export const programCandidateHoldAction = "ingestion.recipe.hold-candidate-diagnostic";
export const candidateHoldActorLabel = "candidate-event-operator";
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const holdReceipt = z.strictObject({
  event: z.unknown(),
  completedAt: captureTimestamp,
  decisionSha256: digest,
});
export const programCandidateHoldReceipt = z.union([
  holdReceipt.extend({ reason: z.enum(["noFacts", "ordinaryAdmissionUnproven"]) }),
  holdReceipt.extend({ reason: z.literal("unresolvedCandidate"), planSha256: digest }),
]);
export async function readWarningHold(
  tx: DatabaseReader,
  where: { target: string } | { resourceKey: string },
) {
  const [audit, duplicate] = await tx.orm.public.AdminAuditEntry.where({
    ...where,
    action: programCandidateHoldAction,
  })
    .select("id", "actorId", "actorLabel", "metadata")
    .limit(2)
    .all();
  if (!audit) return { status: "missing" as const };
  const parsed = programCandidateHoldReceipt.safeParse(audit.metadata);
  if (
    duplicate ||
    audit.actorId !== OPERATOR_ID ||
    audit.actorLabel !== candidateHoldActorLabel ||
    !parsed.success
  )
    return { status: "invalid" as const };
  return { status: "recorded" as const, auditId: audit.id, ...parsed.data };
}

export async function programDiagnosticEpisodeIsOpen(tx: DatabaseReader, episodeSha256: string) {
  return (await readWarningHold(tx, { resourceKey: episodeSha256 })).status === "missing";
}

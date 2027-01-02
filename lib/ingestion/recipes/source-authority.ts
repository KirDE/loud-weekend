import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DatabaseReader } from "../../database.ts";
import { listValues } from "../../database-values.ts";
import {
  type ProgramCandidateAuthority,
  undatedAnnouncementFields,
} from "../recipe-program/candidate-result.ts";
import { jsonDigest } from "./json-digest.ts";
import { sha256Text } from "./capture.ts";
import type { validateStoredRecipeDraft } from "./drafts.ts";
import { followProgramHtmlChild, readsModuleScript } from "./schema.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const commitSha = z.string().regex(/^[0-9a-f]{40}$/);
const sourceFields = z.enum([
  "startDate",
  "endDate",
  "city",
  "venue",
  "lineup",
  "headliners",
  "organizer",
  "status",
  "ticketsUrl",
  "ticketStatus",
  "ordinaryAdmission",
  "camping",
  "arrival",
  "overview",
  "saleStart",
  "ticketCategories",
  "diagnostic",
  "other",
]);
const sourceEffects = z.enum([
  "publication",
  "dateMovedNotification",
  "otherNotifications",
  "provider",
  "manualReview",
  "artistCreation",
  "other",
]);
const distinct = <Value>(values: Value[]) => new Set(values).size === values.length;

export const recipeSourceAuthorityReview = z
  .strictObject({
    version: z.literal(1),
    sourceSha256: digest,
    pairSha256: digest,
    legacyCommitSha: commitSha,
    inventoryEvidenceSha256: digest,
    verificationSha256: digest.optional(),
    transport: z.enum(["directEntry", "composedDocuments", "collector", "manual", "unknown"]),
    fields: z.array(sourceFields).max(sourceFields.options.length).refine(distinct),
    effects: z.array(sourceEffects).max(sourceEffects.options.length).refine(distinct),
  })
  .refine(
    ({ fields, effects, transport, verificationSha256 }) =>
      !fields.includes("diagnostic") ||
      (fields.length === 1 &&
        transport === "directEntry" &&
        !!verificationSha256 &&
        effects.length === 1 &&
        effects[0] === "manualReview"),
  )
  .refine(
    ({ fields, effects, transport }) =>
      fields.length > 0 ||
      (transport === "directEntry" && effects.length === 1 && effects[0] === "manualReview"),
  );
export type RecipeSourceAuthorityReview = z.infer<typeof recipeSourceAuthorityReview>;

/** Field and effect ordering has no impact on the reviewed source scope. */
export function matchesSourceAuthorityReview(
  expected: RecipeSourceAuthorityReview,
  current: RecipeSourceAuthorityReview,
) {
  const normalize = ({ fields, effects, ...review }: RecipeSourceAuthorityReview) => ({
    ...review,
    fields: fields.toSorted(),
    effects: effects.toSorted(),
  });
  return isDeepStrictEqual(normalize(expected), normalize(current));
}

type Source = {
  id: string;
  festivalId: string | null;
  festivalSlug: string;
  editionId: string | null;
  editionYear: number;
  url: string;
  parserKey: string | null;
  strategies: readonly (string | null)[] | null;
  fetchUrl: string | null;
  followLinkPattern: string | null;
  requestHeaders: unknown;
};

type Pair = Pick<ReturnType<typeof validateStoredRecipeDraft>, "binding" | "recipe">;
type AuthorityKey = {
  sourceId: string;
  editionId: string;
  revision: number;
  sourceSha256: string;
  pairSha256: string;
  verificationSha256?: string;
};
export const recipeSourceAuthorityAction = "importer.recipe.source-scope.reviewed";

export function recipeSourceAuthorityKey(
  source: Source,
  revision: number,
  pair: Pair,
): AuthorityKey {
  const { id, festivalId, festivalSlug, editionId, editionYear, url, parserKey } = source;
  if (!editionId) throw new Error("Missing registered recipe edition");
  const sourceSha256 = jsonDigest({
    id,
    festivalId,
    festivalSlug,
    editionId,
    editionYear,
    url,
    parserKey,
    strategies: listValues(source.strategies),
    fetchOverride: source.fetchUrl !== null,
    followLinkOverride: source.followLinkPattern !== null,
    headerOverride: source.requestHeaders !== null,
    ...(pair.binding.registeredFetchUrl && { fetchUrl: source.fetchUrl }),
    ...((readsModuleScript(pair.binding) || followProgramHtmlChild(pair.binding)) && {
      legacyFollowLinkPattern: source.followLinkPattern,
    }),
  });
  const pairSha256 = sha256Text(JSON.stringify({ binding: pair.binding, recipe: pair.recipe }));
  const verificationSha256 =
    "verification" in pair.recipe && pair.recipe.verification
      ? sha256Text(pair.recipe.verification)
      : undefined;
  return {
    sourceId: id,
    editionId,
    revision,
    sourceSha256,
    pairSha256,
    ...(verificationSha256 && { verificationSha256 }),
  };
}

function resourceScope(key: AuthorityKey) {
  return "recipe-source-scope:" + jsonDigest(key);
}

export async function readRecipeSourceAuthority(reader: DatabaseReader, key: AuthorityKey) {
  const audit = await reader.orm.public.AdminAuditEntry.where({
    action: recipeSourceAuthorityAction,
    resourceKind: null,
    resourceKey: key.sourceId,
    target: resourceScope(key),
  })
    .orderBy([(entry) => entry.createdAt.desc(), (entry) => entry.id.desc()])
    .select("id", "actorId", "afterValue")
    .first();
  if (!audit?.actorId) return null;
  const parsed = recipeSourceAuthorityReview.safeParse(audit.afterValue);
  if (!parsed.success) return null;
  const review = parsed.data;
  if (
    review.sourceSha256 !== key.sourceSha256 ||
    review.pairSha256 !== key.pairSha256 ||
    review.verificationSha256 !== key.verificationSha256
  )
    return null;
  return { id: audit.id, actorId: audit.actorId, review };
}

export function recordsCompleteDateAuthority(
  authority: Awaited<ReturnType<typeof readRecipeSourceAuthority>>,
) {
  const review = authority?.review;
  if (!review) return false;
  return (
    review.transport === "directEntry" &&
    review.fields.length === 2 &&
    review.fields.includes("startDate") &&
    review.fields.includes("endDate") &&
    review.effects.length === 2 &&
    review.effects.includes("publication") &&
    review.effects.includes("dateMovedNotification")
  );
}

export function recordsCompleteArchiveAuthority(
  authority: Awaited<ReturnType<typeof readRecipeSourceAuthority>>,
) {
  const review = authority?.review;
  return (
    review?.transport === "directEntry" &&
    review.fields.length === 0 &&
    review.effects.length === 1 &&
    review.effects[0] === "manualReview"
  );
}

/** Match the reviewed source scope. Ticket navigation can be approved separately from ordinary stock. */
export function recordsCompleteCandidateAuthority(
  authority: Awaited<ReturnType<typeof readRecipeSourceAuthority>>,
  allowedFields: ProgramCandidateAuthority["allowedFields"],
  transport: "directEntry" | "composedDocuments" = "directEntry",
  reviewOnly:
    | boolean
    | "rosterAdditions"
    | "undatedAnnouncement"
    | "partialAnnouncement"
    | "partialArtistCreation" = false,
) {
  const review = authority?.review;
  if (!review || review.transport !== transport || review.effects.includes("other")) return false;
  const fields = review.fields.flatMap((field) =>
    field === "ordinaryAdmission" ? ["ticketsUrl", "ticketStatus"] : [field],
  );
  if (!isDeepStrictEqual(fields.toSorted(), allowedFields.toSorted())) return false;

  const effects = new Set(review.effects);
  const creation = reviewOnly === "partialArtistCreation";
  if (effects.has("artistCreation") !== creation || (creation && !review.verificationSha256))
    return false;
  if (typeof reviewOnly === "string") {
    const scoped =
      reviewOnly === "undatedAnnouncement"
        ? !!review.verificationSha256 && undatedAnnouncementFields(fields)
        : reviewOnly === "rosterAdditions"
          ? transport === "directEntry"
          : transport === "composedDocuments" &&
            isDeepStrictEqual(review.fields.toSorted(), ["lineup", "ordinaryAdmission", "status"]);
    return (
      scoped &&
      effects.size === (creation ? 4 : 3) &&
      effects.has("publication") &&
      effects.has("manualReview") &&
      effects.has("otherNotifications")
    );
  }
  if (reviewOnly) return effects.size === 1 && effects.has("manualReview");
  const stockOnly = review.fields.includes("ticketStatus");
  if (stockOnly && (transport !== "directEntry" || fields.length !== 1)) return false;
  const roster = fields.includes("lineup") || fields.includes("headliners");
  const dates = fields.includes("startDate") || fields.includes("endDate");
  const admission = fields.includes("ticketStatus");
  return (
    effects.has("publication") &&
    (!dates || effects.has("dateMovedNotification")) &&
    (!roster || effects.has("provider")) &&
    (!(roster || admission) || effects.has("otherNotifications"))
  );
}

export async function appendRecipeSourceAuthority(
  tx: DatabaseReader,
  key: AuthorityKey,
  actorId: string,
  review: RecipeSourceAuthorityReview,
) {
  if (
    review.sourceSha256 !== key.sourceSha256 ||
    review.pairSha256 !== key.pairSha256 ||
    review.verificationSha256 !== key.verificationSha256
  )
    throw new Error("Recipe source scope evidence does not match the current draft and source");
  return tx.orm.public.AdminAuditEntry.select("id").create({
    actorId,
    actorLabel: "importer-recipe-operator",
    action: recipeSourceAuthorityAction,
    resourceKey: key.sourceId,
    target: resourceScope(key),
    afterValue: review,
    metadata: { editionId: key.editionId, revision: key.revision },
  });
}

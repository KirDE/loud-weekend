import { isDeepStrictEqual } from "node:util";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { importedEditionSql, importedEditionWhere } from "../../catalog/new-edition.ts";
import { mapSource, refreshCadence } from "../../sources/repository.ts";
import type { RefreshPolicy } from "../types.ts";
import { RecipeSelectionConflictError } from "./activation.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";
import { within } from "../../transaction-bridge.ts";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const pageUrl = z
  .url()
  .max(2048)
  .refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      !url.search &&
      !url.hash &&
      url.href === value
    );
  });

const reviewReason = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine((value) => !/\p{Cc}/u.test(value));

export const moveSourceInput = z
  .strictObject({
    operation: z.literal("moveSource"),
    sourceId: id,
    editionId: id,
    expectedUrl: z.string().max(2048),
    url: pageUrl,
    clearFollowLink: z.literal(true).optional(),
    reason: reviewReason,
  })
  .refine(({ expectedUrl, url, clearFollowLink }) => clearFollowLink || expectedUrl !== url);

export const retireSourceInput = z.strictObject({
  operation: z.literal("retireSource"),
  sourceId: id,
  editionId: id,
  expectedUrl: z.string().max(2048),
  confirmLastSource: z.literal(true).optional(),
  reason: reviewReason,
});

const refreshPolicy = z.enum(Object.keys(refreshCadence) as [RefreshPolicy, ...RefreshPolicy[]]);

export const enableSourceInput = z.strictObject({
  operation: z.literal("enableSource"),
  sourceId: id,
  editionId: id,
  expectedUrl: z.string().max(2048),
  refreshPolicy,
  reason: reviewReason,
});

export const changeSourceCadenceInput = enableSourceInput.extend({
  operation: z.literal("changeSourceCadence"),
  expectedRefreshPolicy: refreshPolicy,
});

export const registerSourceInput = z.strictObject({
  operation: z.literal("registerSource"),
  festivalSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]*$/)
    .max(160),
  editionId: id,
  url: pageUrl,
  refreshPolicy,
  reason: reviewReason,
});

export const sourceMoveAction = "importer.source.url.moved";
export const sourceRetireAction = "importer.source.retired";
export const sourceEnableAction = "importer.source.enabled";
export const sourceCadenceAction = "importer.source.cadence.changed";
export const sourceRegisterAction = "importer.source.registered";

/** Lock the selection of the named source and return the source if its state permits the change. */
async function lockDeselectedSource(
  tx: Prisma.TransactionClient,
  { sourceId, editionId, expectedUrl }: Record<"sourceId" | "editionId" | "expectedUrl", string>,
  actorId: string,
  change: "moving" | "retiring" | "enabling",
) {
  await lockRecipeReviewAdministrator(await within(tx), actorId);
  // Same lock order as a native claim: selection, then source.
  const [selection] = await tx.$queryRaw<{ revision: number | null }[]>`
    SELECT revision FROM "ImporterRecipeActivation" WHERE "sourceId" = ${sourceId} FOR UPDATE
  `;
  // A concurrent change of this row aborts the later update, so these checks stay true.
  const source = await tx.festivalSource.findUnique({ where: { id: sourceId } });
  if (source?.url !== expectedUrl || source.editionId !== editionId)
    throw new RecipeSelectionConflictError("No source has this ID, edition and address");
  // A repeated request only reads the stored state.
  if (change === "enabling" && source.enabled) return source;
  if (selection?.revision != null)
    throw new RecipeSelectionConflictError(`Deselect the recipe before ${change} its source`);
  if (!source.enabled && change !== "enabling")
    throw new RecipeSelectionConflictError("Source is disabled");
  return source;
}

const noLiveLease = Prisma.sql`
  ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
`;
/** The source alias is `s`. A hidden new edition counts as well. */
const hasCurrentEdition = Prisma.sql`
  EXISTS (SELECT 1 FROM "FestivalEdition" e WHERE e.id = s."editionId" AND ${importedEditionSql("e")}
    AND e.year = s."editionYear" AND e."festivalId" = s."festivalId" FOR SHARE)
`;
/** Only a claim clears the review pin or expired lease of a recipe, and no deselected source is claimed. */
const clearOldClaim = Prisma.sql`
  "reviewPinId" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
  "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
  "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
`;

/**
 * Follow an official page to its new address. A selected recipe binds the old address, so it must be
 * deselected first. Schedule, retry deadline and failure history stay with the source. A stored page
 * sequence finds its own pages, so the move can also drop the legacy follow pattern.
 */
export async function moveRecipeSource(
  db: PrismaClient,
  value: z.input<typeof moveSourceInput>,
  actorId: string,
) {
  const command = moveSourceInput.parse(value);
  const { sourceId, editionId, expectedUrl, url, clearFollowLink, reason } = command;
  return db.$transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "moving");
      if (previous.deprecatedAt) throw new RecipeSelectionConflictError("Source is deprecated");
      if (previous.fetchUrl) throw new RecipeSelectionConflictError("Source has a fetch override");
      const { festivalSlug, followLinkPattern, reviewPinId, leaseRecipeAttemptId } = previous;
      if (await tx.festivalSource.count({ where: { festivalSlug, url, id: { not: sourceId } } }))
        throw new RecipeSelectionConflictError("Another source of the festival has this address");
      const moved = await tx.$executeRaw`
        UPDATE "FestivalSource" s
        SET url = ${url},
          "followLinkPattern" = CASE WHEN ${Boolean(clearFollowLink)} THEN NULL ELSE "followLinkPattern" END,
          ${clearOldClaim},
          "legacyReviewAfter" = greatest(clock_timestamp() AT TIME ZONE 'UTC', "lastAttemptAt")
        WHERE s.id = ${sourceId} AND ${noLiveLease} AND ${hasCurrentEdition}
      `;
      if (moved !== 1)
        throw new RecipeSelectionConflictError("Source has a live lease or no current edition");
      const source = await tx.festivalSource.findUniqueOrThrow({
        where: { id: sourceId },
        include: { edition: { select: { festivalId: true, year: true } } },
      });
      mapSource(source);
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: sourceMoveAction,
          resourceKey: sourceId,
          beforeValue: { url: expectedUrl, followLinkPattern, reviewPinId, leaseRecipeAttemptId },
          afterValue: { url, followLinkPattern: source.followLinkPattern },
          metadata: { editionId, reason },
        },
        select: { id: true },
      });
      return { sourceId, url, nextRunAt: source.nextRunAt, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/**
 * Switch off a replaced or unused source. The row stays, because its attempts, candidates and recipe
 * drafts belong to it.
 */
export async function retireRecipeSource(
  db: PrismaClient,
  value: z.input<typeof retireSourceInput>,
  actorId: string,
) {
  const command = retireSourceInput.parse(value);
  const { sourceId, editionId, confirmLastSource, reason } = command;
  return db.$transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "retiring");
      const { url, reviewPinId, leaseRecipeAttemptId } = previous;
      const others = { enabled: true, id: { not: sourceId } };
      const lastSource = Boolean(
        await tx.festivalEdition.count({
          where: { id: editionId, recordState: "CURRENT", sources: { none: others } },
        }),
      );
      if (lastSource && !confirmLastSource)
        throw new RecipeSelectionConflictError(
          "This is the last enabled source of a current edition. Set confirmLastSource to retire it",
        );
      const retired = await tx.$executeRaw`
        UPDATE "FestivalSource" SET enabled = false, ${clearOldClaim}
        WHERE id = ${sourceId} AND ${noLiveLease}
      `;
      if (retired !== 1) throw new RecipeSelectionConflictError("Source has a live lease");
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: sourceRetireAction,
          resourceKey: sourceId,
          beforeValue: { url, enabled: true, reviewPinId, leaseRecipeAttemptId },
          afterValue: { url, enabled: false },
          metadata: { editionId, reason, lastSource },
        },
        select: { id: true },
      });
      return { sourceId, url, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/**
 * Switch a disabled source of a current edition on again. Like a registered source, it stays unclaimed
 * until a recipe is selected and first becomes due one regular cadence from now. Its old failures end
 * here: a streak that continued over the pause would mark the source as deprecated before any check.
 */
export async function enableRecipeSource(
  db: PrismaClient,
  value: z.input<typeof enableSourceInput>,
  actorId: string,
) {
  const command = enableSourceInput.parse(value);
  const { sourceId, editionId, refreshPolicy, reason } = command;
  return db.$transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "enabling");
      const { url } = previous;
      if (previous.enabled) {
        if (previous.refreshPolicy !== refreshPolicy)
          throw new RecipeSelectionConflictError("Source is enabled with another refresh policy");
        const audit = await tx.adminAuditEntry.findFirst({
          where: { action: sourceEnableAction, resourceKey: sourceId },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return { sourceId, url, nextRunAt: previous.nextRunAt, auditId: audit?.id ?? null };
      }
      const cadenceSeconds = refreshCadence[refreshPolicy];
      const enabled = await tx.$executeRaw`
        UPDATE "FestivalSource" s
        SET enabled = true, "refreshPolicy" = ${refreshPolicy}, "cadenceSeconds" = ${cadenceSeconds},
          "nextRunAt" = (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${cadenceSeconds}),
          "consecutiveFailures" = 0, "failureStartedAt" = NULL, "deprecatedAt" = NULL, "lastError" = NULL,
          ${clearOldClaim}
        WHERE s.id = ${sourceId} AND ${noLiveLease} AND ${hasCurrentEdition}
      `;
      if (enabled !== 1)
        throw new RecipeSelectionConflictError("Source has a live lease or no current edition");
      const source = await tx.festivalSource.findUniqueOrThrow({
        where: { id: sourceId },
        include: { edition: { select: { festivalId: true, year: true } } },
      });
      mapSource(source);
      const { nextRunAt } = source;
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: sourceEnableAction,
          resourceKey: sourceId,
          beforeValue: {
            url,
            enabled: false,
            refreshPolicy: previous.refreshPolicy,
            cadenceSeconds: previous.cadenceSeconds,
            nextRunAt: previous.nextRunAt,
            consecutiveFailures: previous.consecutiveFailures,
            failureStartedAt: previous.failureStartedAt,
            deprecatedAt: previous.deprecatedAt,
            lastError: previous.lastError,
            reviewPinId: previous.reviewPinId,
            leaseRecipeAttemptId: previous.leaseRecipeAttemptId,
          },
          afterValue: { url, enabled: true, refreshPolicy, cadenceSeconds, nextRunAt },
          metadata: { editionId, reason },
        },
        select: { id: true },
      });
      return { sourceId, url, nextRunAt, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

type SourceSchedule = { refreshPolicy: string; cadenceSeconds: number; nextRunAt: Date | null };

/** Change the regular interval in place. A completed review also depends on the source's updatedAt. */
export async function changeSourceCadence(
  db: PrismaClient,
  value: z.input<typeof changeSourceCadenceInput>,
  actorId: string,
) {
  const {
    sourceId,
    editionId,
    expectedUrl: url,
    expectedRefreshPolicy,
    refreshPolicy,
    reason,
  } = changeSourceCadenceInput.parse(value);
  const cadenceSeconds = refreshCadence[refreshPolicy];
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(await within(tx), actorId);
      const [before] = await tx.$queryRaw<SourceSchedule[]>`
        SELECT "refreshPolicy", "cadenceSeconds", "nextRunAt" FROM "FestivalSource" s
        WHERE s.id = ${sourceId} AND "editionId" = ${editionId} AND s.url = ${url}
          AND enabled AND "deprecatedAt" IS NULL AND "configurationBackfilledAt" IS NOT NULL
          AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0 AND ${noLiveLease} AND ${hasCurrentEdition}
        FOR UPDATE
      `;
      if (!before)
        throw new RecipeSelectionConflictError("No matching active source without a live lease");
      const action = sourceCadenceAction;
      const metadata = { editionId, url, reason };
      if (before.refreshPolicy === refreshPolicy && before.cadenceSeconds === cadenceSeconds) {
        const audit = await tx.adminAuditEntry.findFirst({
          where: {
            action,
            resourceKey: sourceId,
            actorId,
            metadata: { equals: metadata },
            beforeValue: { path: ["refreshPolicy"], equals: expectedRefreshPolicy },
            afterValue: { path: ["refreshPolicy"], equals: refreshPolicy },
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
        });
        return { sourceId, url, ...before, auditId: audit?.id ?? null };
      }
      if (before.refreshPolicy !== expectedRefreshPolicy)
        throw new RecipeSelectionConflictError("Source refresh policy has changed");

      // Only shorten an ordinary slot. A deferral can have zero failures and a future retry time.
      const [after] = await tx.$queryRaw<SourceSchedule[]>`
        UPDATE "FestivalSource" SET "refreshPolicy" = ${refreshPolicy}, "cadenceSeconds" = ${cadenceSeconds},
          "nextRunAt" = CASE WHEN "cadenceSeconds" > ${cadenceSeconds}
            AND "consecutiveFailures" = 0 AND "lastError" IS NULL AND "failureStartedAt" IS NULL
            AND "lastAttemptAt" = "lastSuccessAt" AND "updatedAt" = "lastAttemptAt"
            AND "nextRunAt" > (clock_timestamp() AT TIME ZONE 'UTC')
            AND "nextRunAt" = "lastSuccessAt" + make_interval(secs => "cadenceSeconds")
            THEN "lastSuccessAt" + make_interval(secs => ${cadenceSeconds})
            ELSE "nextRunAt" END
        WHERE id = ${sourceId}
        RETURNING "refreshPolicy", "cadenceSeconds", "nextRunAt"
      `;
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action,
          resourceKey: sourceId,
          beforeValue: before,
          afterValue: after,
          metadata,
        },
        select: { id: true },
      });
      return { sourceId, url, ...after, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/**
 * Add an official page to its current edition. The source has no parser of its own: it stays
 * unclaimed until a recipe is selected and first becomes due one regular cadence from now.
 */
export async function registerRecipeSource(
  db: PrismaClient,
  value: z.input<typeof registerSourceInput>,
  actorId: string,
) {
  const { festivalSlug, editionId, url, refreshPolicy, reason } = registerSourceInput.parse(value);
  return db.$transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(await within(tx), actorId);
      const edition = await tx.festivalEdition.findFirst({
        where: { id: editionId, ...importedEditionWhere, festival: { slug: festivalSlug } },
        select: { festivalId: true, year: true },
      });
      if (!edition) throw new RecipeSelectionConflictError("Select the current festival edition");
      const configuration = {
        festivalId: edition.festivalId,
        editionId,
        editionYear: edition.year,
        strategies: ["manual_review"],
        parserKey: "manual_review",
        refreshPolicy,
        cadenceSeconds: refreshCadence[refreshPolicy],
        enabled: true,
      };
      const registered = await tx.festivalSource.findUnique({
        where: { festivalSlug_url: { festivalSlug, url } },
      });
      if (registered) {
        if (!registered.enabled)
          throw new RecipeSelectionConflictError("Source is disabled. Use enableSource");
        const { fetchUrl, followLinkPattern, requestHeaders, deprecatedAt } = registered;
        if (
          fetchUrl ||
          followLinkPattern ||
          requestHeaders ||
          deprecatedAt ||
          !registered.configurationBackfilledAt ||
          !isDeepStrictEqual({ ...registered, ...configuration }, registered)
        )
          throw new RecipeSelectionConflictError("Source is registered with other settings");
        const audit = await tx.adminAuditEntry.findFirst({
          where: { action: sourceRegisterAction, resourceKey: registered.id },
          select: { id: true },
        });
        return {
          sourceId: registered.id,
          url,
          nextRunAt: registered.nextRunAt,
          auditId: audit?.id ?? null,
        };
      }
      const now = new Date();
      const source = await tx.festivalSource.create({
        data: {
          ...configuration,
          festivalSlug,
          url,
          nextRunAt: new Date(now.getTime() + configuration.cadenceSeconds * 1000),
          configurationBackfilledAt: now,
        },
        include: { edition: { select: { festivalId: true, year: true } } },
      });
      mapSource(source);
      const audit = await tx.adminAuditEntry.create({
        data: {
          actorId,
          actorLabel: "administrator",
          action: sourceRegisterAction,
          resourceKey: source.id,
          afterValue: { url, refreshPolicy },
          metadata: { festivalSlug, editionId, reason },
        },
        select: { id: true },
      });
      return { sourceId: source.id, url, nextRunAt: source.nextRunAt, auditId: audit.id };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

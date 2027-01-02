import { isDeepStrictEqual } from "node:util";
import type { Database, DatabaseReader } from "../../database.ts";
import { and } from "@prisma/orm-postgres/orm-client";
import { param } from "@prisma/orm-postgres/runtime";
import { z } from "zod";
import { importedEditionText, isImportedEdition } from "../../catalog/new-edition.ts";
import { constantSql } from "../../database-values.ts";
import { mapSource, refreshCadence } from "../../sources/repository.ts";
import type { RefreshPolicy } from "../types.ts";
import { RecipeSelectionConflictError } from "./activation.ts";
import { lockRecipeReviewAdministrator } from "./review-preflight.ts";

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
  tx: DatabaseReader,
  { sourceId, editionId, expectedUrl }: Record<"sourceId" | "editionId" | "expectedUrl", string>,
  actorId: string,
  change: "moving" | "retiring" | "enabling",
) {
  await lockRecipeReviewAdministrator(tx, actorId);
  // Same lock order as a native claim: selection, then source.
  const { FestivalSource, ImporterRecipeActivation } = tx.orm.public;
  const selection = await ImporterRecipeActivation.where({ sourceId })
    .select("revision")
    .forUpdate()
    .first();
  // A concurrent change of this row aborts the later update, so these checks stay true.
  const source = await FestivalSource.where({ id: sourceId }).first();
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

/** The conditions and changes of the operations below. The source alias is `s`. */
const sourceSql = ({ raw }: DatabaseReader) => ({
  noLiveLease: raw.sql`
    ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= (clock_timestamp() AT TIME ZONE 'UTC'))
  `.returns("pg/bool@1"),
  /** A hidden new edition counts as well. */
  hasCurrentEdition: raw
    .sql(
      constantSql(`EXISTS (SELECT 1 FROM "FestivalEdition" e
        WHERE e.id = s."editionId" AND ${importedEditionText("e")}
          AND e.year = s."editionYear" AND e."festivalId" = s."festivalId" FOR SHARE)`),
    )
    .returns("pg/bool@1"),
  /** Only a claim clears the review pin or expired lease of a recipe, and no deselected source is claimed. */
  clearOldClaim: raw.sql`
    "reviewPinId" = NULL, "leaseOwner" = NULL, "leaseExpiresAt" = NULL,
    "leaseRecipeRevision" = NULL, "leaseRecipeGeneration" = NULL, "leaseRecipeAttemptId" = NULL,
    "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
  `.returns("pg/text@1"),
});

/** The stored source, if its settings are complete and valid. */
async function readMappedSource(tx: DatabaseReader, id: string) {
  const source = await tx.orm.public.FestivalSource.where({ id })
    .include("edition", (edition) => edition.select("festivalId", "year"))
    .firstOrThrow();
  mapSource(source);
  return source;
}

/**
 * Follow an official page to its new address. A selected recipe binds the old address, so it must be
 * deselected first. Schedule, retry deadline and failure history stay with the source. A stored page
 * sequence finds its own pages, so the move can also drop the legacy follow pattern.
 */
export async function moveRecipeSource(
  database: Database,
  value: z.input<typeof moveSourceInput>,
  actorId: string,
) {
  const command = moveSourceInput.parse(value);
  const { sourceId, editionId, expectedUrl, url, clearFollowLink, reason } = command;
  return database.transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "moving");
      if (previous.deprecatedAt) throw new RecipeSelectionConflictError("Source is deprecated");
      if (previous.fetchUrl) throw new RecipeSelectionConflictError("Source has a fetch override");
      const { festivalSlug, followLinkPattern, reviewPinId, leaseRecipeAttemptId } = previous;
      const { AdminAuditEntry, FestivalSource } = tx.orm.public;
      const other = await FestivalSource.where({ festivalSlug, url })
        .where((source) => source.id.neq(sourceId))
        .select("id")
        .first();
      if (other)
        throw new RecipeSelectionConflictError("Another source of the festival has this address");
      const { noLiveLease, hasCurrentEdition, clearOldClaim } = sourceSql(tx);
      const move = tx.raw.sql`
        UPDATE "FestivalSource" s
        SET url = ${url},
          "followLinkPattern" = CASE WHEN ${Boolean(clearFollowLink)}::bool THEN NULL ELSE "followLinkPattern" END,
          ${clearOldClaim},
          "legacyReviewAfter" = greatest(clock_timestamp() AT TIME ZONE 'UTC', "lastAttemptAt")
        WHERE s.id = ${sourceId} AND ${noLiveLease} AND ${hasCurrentEdition}
      `;
      const { affectedRows: moved } = await tx.execute(move.affectedCount().build());
      if (moved !== 1)
        throw new RecipeSelectionConflictError("Source has a live lease or no current edition");
      const source = await readMappedSource(tx, sourceId);
      const audit = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action: sourceMoveAction,
        resourceKey: sourceId,
        beforeValue: { url: expectedUrl, followLinkPattern, reviewPinId, leaseRecipeAttemptId },
        afterValue: { url, followLinkPattern: source.followLinkPattern },
        metadata: { editionId, reason },
      });
      return { sourceId, url, nextRunAt: source.nextRunAt, auditId: audit.id };
    },
    { isolationLevel: "Serializable" },
  );
}

/**
 * Switch off a replaced or unused source. The row stays, because its attempts, candidates and recipe
 * drafts belong to it.
 */
export async function retireRecipeSource(
  database: Database,
  value: z.input<typeof retireSourceInput>,
  actorId: string,
) {
  const command = retireSourceInput.parse(value);
  const { sourceId, editionId, confirmLastSource, reason } = command;
  return database.transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "retiring");
      const { url, reviewPinId, leaseRecipeAttemptId } = previous;
      const { AdminAuditEntry, FestivalEdition } = tx.orm.public;
      const lastSource = Boolean(
        await FestivalEdition.where({ id: editionId, recordState: "CURRENT" })
          .where((edition) =>
            edition.sources.none((source) => and(source.enabled.eq(true), source.id.neq(sourceId))),
          )
          .select("id")
          .first(),
      );
      if (lastSource && !confirmLastSource)
        throw new RecipeSelectionConflictError(
          "This is the last enabled source of a current edition. Set confirmLastSource to retire it",
        );
      const { noLiveLease, clearOldClaim } = sourceSql(tx);
      const retire = tx.raw.sql`
        UPDATE "FestivalSource" SET enabled = false, ${clearOldClaim}
        WHERE id = ${sourceId} AND ${noLiveLease}
      `;
      const { affectedRows: retired } = await tx.execute(retire.affectedCount().build());
      if (retired !== 1) throw new RecipeSelectionConflictError("Source has a live lease");
      const audit = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action: sourceRetireAction,
        resourceKey: sourceId,
        beforeValue: { url, enabled: true, reviewPinId, leaseRecipeAttemptId },
        afterValue: { url, enabled: false },
        metadata: { editionId, reason, lastSource },
      });
      return { sourceId, url, auditId: audit.id };
    },
    { isolationLevel: "Serializable" },
  );
}

/**
 * Switch a disabled source of a current edition on again. Like a registered source, it stays unclaimed
 * until a recipe is selected and first becomes due one regular cadence from now. Its old failures end
 * here: a streak that continued over the pause would mark the source as deprecated before any check.
 */
export async function enableRecipeSource(
  database: Database,
  value: z.input<typeof enableSourceInput>,
  actorId: string,
) {
  const command = enableSourceInput.parse(value);
  const { sourceId, editionId, refreshPolicy, reason } = command;
  return database.transaction(
    async (tx) => {
      const previous = await lockDeselectedSource(tx, command, actorId, "enabling");
      const { AdminAuditEntry } = tx.orm.public;
      const { url } = previous;
      if (previous.enabled) {
        if (previous.refreshPolicy !== refreshPolicy)
          throw new RecipeSelectionConflictError("Source is enabled with another refresh policy");
        const audit = await AdminAuditEntry.where({
          action: sourceEnableAction,
          resourceKey: sourceId,
        })
          .orderBy((entry) => entry.createdAt.desc())
          .select("id")
          .first();
        return { sourceId, url, nextRunAt: previous.nextRunAt, auditId: audit?.id ?? null };
      }
      const cadenceSeconds = refreshCadence[refreshPolicy];
      const { noLiveLease, hasCurrentEdition, clearOldClaim } = sourceSql(tx);
      const enable = tx.raw.sql`
        UPDATE "FestivalSource" s
        SET enabled = true, "refreshPolicy" = ${refreshPolicy}, "cadenceSeconds" = ${cadenceSeconds}::int,
          "nextRunAt" = (clock_timestamp() AT TIME ZONE 'UTC') + make_interval(secs => ${cadenceSeconds}::int),
          "consecutiveFailures" = 0, "failureStartedAt" = NULL, "deprecatedAt" = NULL, "lastError" = NULL,
          ${clearOldClaim}
        WHERE s.id = ${sourceId} AND ${noLiveLease} AND ${hasCurrentEdition}
      `;
      const { affectedRows: enabled } = await tx.execute(enable.affectedCount().build());
      if (enabled !== 1)
        throw new RecipeSelectionConflictError("Source has a live lease or no current edition");
      const source = await readMappedSource(tx, sourceId);
      const { nextRunAt } = source;
      const audit = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action: sourceEnableAction,
        resourceKey: sourceId,
        beforeValue: {
          url,
          enabled: false,
          refreshPolicy: previous.refreshPolicy,
          cadenceSeconds: previous.cadenceSeconds,
          nextRunAt: previous.nextRunAt?.toISOString() ?? null,
          consecutiveFailures: previous.consecutiveFailures,
          failureStartedAt: previous.failureStartedAt?.toISOString() ?? null,
          deprecatedAt: previous.deprecatedAt?.toISOString() ?? null,
          lastError: previous.lastError,
          reviewPinId: previous.reviewPinId,
          leaseRecipeAttemptId: previous.leaseRecipeAttemptId,
        },
        afterValue: {
          url,
          enabled: true,
          refreshPolicy,
          cadenceSeconds,
          nextRunAt: nextRunAt?.toISOString() ?? null,
        },
        metadata: { editionId, reason },
      });
      return { sourceId, url, nextRunAt, auditId: audit.id };
    },
    { isolationLevel: "Serializable" },
  );
}

const schedule = {
  refreshPolicy: "pg/text@1",
  cadenceSeconds: "pg/int4@1",
  nextRunAt: { codecId: "pg/timestamp-date@1", nullable: true },
} as const;
const storedSchedule = <T extends { nextRunAt: Date | null }>({ nextRunAt, ...values }: T) => ({
  ...values,
  nextRunAt: nextRunAt?.toISOString() ?? null,
});

/** Change the regular interval in place. A completed review also depends on the source's updatedAt. */
export async function changeSourceCadence(
  database: Database,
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
  return database.transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const { AdminAuditEntry } = tx.orm.public;
      const { noLiveLease, hasCurrentEdition } = sourceSql(tx);
      const active = tx.raw.sql`
        SELECT "refreshPolicy", "cadenceSeconds", "nextRunAt" FROM "FestivalSource" s
        WHERE s.id = ${sourceId} AND "editionId" = ${editionId} AND s.url = ${url}
          AND enabled AND "deprecatedAt" IS NULL AND "configurationBackfilledAt" IS NOT NULL
          AND "parserKey" IS NOT NULL AND "cadenceSeconds" > 0 AND ${noLiveLease} AND ${hasCurrentEdition}
        FOR UPDATE
      `;
      const [before] = await tx.query(active.returnsRow(schedule).build());
      if (!before)
        throw new RecipeSelectionConflictError("No matching active source without a live lease");
      const action = sourceCadenceAction;
      const metadata = { editionId, url, reason };
      if (before.refreshPolicy === refreshPolicy && before.cadenceSeconds === cadenceSeconds) {
        const audit = await AdminAuditEntry.where({ action, resourceKey: sourceId, actorId })
          .where((entry) =>
            tx.raw.sql`${entry.metadata} = ${param(metadata, { codecId: "pg/jsonb@1" })}::jsonb
              AND ${entry.beforeValue}->>'refreshPolicy' = ${expectedRefreshPolicy}
              AND ${entry.afterValue}->>'refreshPolicy' = ${refreshPolicy}`.returns("pg/bool@1"),
          )
          .orderBy((entry) => entry.createdAt.desc())
          .select("id")
          .first();
        return { sourceId, url, ...before, auditId: audit?.id ?? null };
      }
      if (before.refreshPolicy !== expectedRefreshPolicy)
        throw new RecipeSelectionConflictError("Source refresh policy has changed");

      // Only shorten an ordinary slot. A deferral can have zero failures and a future retry time.
      const change = tx.raw.sql`
        UPDATE "FestivalSource" SET "refreshPolicy" = ${refreshPolicy}, "cadenceSeconds" = ${cadenceSeconds}::int,
          "nextRunAt" = CASE WHEN "cadenceSeconds" > ${cadenceSeconds}::int
            AND "consecutiveFailures" = 0 AND "lastError" IS NULL AND "failureStartedAt" IS NULL
            AND "lastAttemptAt" = "lastSuccessAt" AND "updatedAt" = "lastAttemptAt"
            AND "nextRunAt" > (clock_timestamp() AT TIME ZONE 'UTC')
            AND "nextRunAt" = "lastSuccessAt" + make_interval(secs => "cadenceSeconds")
            THEN "lastSuccessAt" + make_interval(secs => ${cadenceSeconds}::int)
            ELSE "nextRunAt" END
        WHERE id = ${sourceId}
        RETURNING "refreshPolicy", "cadenceSeconds", "nextRunAt"
      `;
      const [after] = await tx.query(change.returnsRow(schedule).build());
      const audit = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action,
        resourceKey: sourceId,
        beforeValue: storedSchedule(before),
        afterValue: storedSchedule(after),
        metadata,
      });
      return { sourceId, url, ...after, auditId: audit.id };
    },
    { isolationLevel: "Serializable" },
  );
}

/**
 * Add an official page to its current edition. The source has no parser of its own: it stays
 * unclaimed until a recipe is selected and first becomes due one regular cadence from now.
 */
export async function registerRecipeSource(
  database: Database,
  value: z.input<typeof registerSourceInput>,
  actorId: string,
) {
  const { festivalSlug, editionId, url, refreshPolicy, reason } = registerSourceInput.parse(value);
  return database.transaction(
    async (tx) => {
      await lockRecipeReviewAdministrator(tx, actorId);
      const { AdminAuditEntry, FestivalEdition, FestivalSource } = tx.orm.public;
      const edition = await FestivalEdition.where({ id: editionId })
        .where(isImportedEdition)
        .where((row) => row.festival.some({ slug: festivalSlug }))
        .select("festivalId", "year")
        .first();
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
      const registered = await FestivalSource.where({ festivalSlug, url }).first();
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
        const audit = await AdminAuditEntry.where({
          action: sourceRegisterAction,
          resourceKey: registered.id,
        })
          .select("id")
          .first();
        return {
          sourceId: registered.id,
          url,
          nextRunAt: registered.nextRunAt,
          auditId: audit?.id ?? null,
        };
      }
      const now = new Date();
      const { id } = await FestivalSource.select("id").create({
        ...configuration,
        festivalSlug,
        url,
        nextRunAt: new Date(now.getTime() + configuration.cadenceSeconds * 1000),
        configurationBackfilledAt: now,
      });
      const source = await readMappedSource(tx, id);
      const audit = await AdminAuditEntry.select("id").create({
        actorId,
        actorLabel: "administrator",
        action: sourceRegisterAction,
        resourceKey: source.id,
        afterValue: { url, refreshPolicy },
        metadata: { festivalSlug, editionId, reason },
      });
      return { sourceId: source.id, url, nextRunAt: source.nextRunAt, auditId: audit.id };
    },
    { isolationLevel: "Serializable" },
  );
}

import type { PrismaClient } from "@prisma/client";
import { recipeSelectionAction } from "./recipes/program-selection.ts";

// Aggregate only; never expose source identifiers, URLs, parser keys, errors or event payloads.
// `unknownParserKeys` keeps its deployed name. It counts enabled sources the importer
// cannot claim, because no recipe is selected or the configuration is incomplete.

/** Enabled sources with a selected recipe and a complete configuration. The importer claims only these. */
export const claimableSource = {
  enabled: true,
  configurationBackfilledAt: { not: null },
  festivalId: { not: null },
  editionId: { not: null },
  parserKey: { not: null },
  cadenceSeconds: { gt: 0 },
  recipeActivation: { is: { revision: { not: null } } },
} as const;

export async function dueWorkerHealth(db: PrismaClient, now = new Date()) {
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid health clock");
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const [due, queueLagged, active, expired, error, pending, lagged, enabled, claimable, engines] =
    await Promise.all([
      db.festivalSource.count({
        where: {
          ...claimableSource,
          OR: [{ nextRunAt: null }, { nextRunAt: { lte: now } }],
          AND: [{ OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] }],
        },
      }),
      db.festivalSource.count({
        where: {
          ...claimableSource,
          nextRunAt: { lte: hourAgo },
          OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
        },
      }),
      db.festivalSource.count({
        where: { ...claimableSource, leaseOwner: { not: null }, leaseExpiresAt: { gt: now } },
      }),
      db.festivalSource.count({
        where: { ...claimableSource, leaseOwner: { not: null }, leaseExpiresAt: { lte: now } },
      }),
      db.festivalSource.count({ where: { enabled: true, consecutiveFailures: { gt: 0 } } }),
      db.ingestionNotificationOutbox.count({ where: { deliveredAt: null } }),
      db.ingestionNotificationOutbox.count({
        where: { deliveredAt: null, createdAt: { lte: hourAgo } },
      }),
      db.festivalSource.count({ where: { enabled: true } }),
      db.festivalSource.count({ where: claimableSource }),
      recipeEngineCounts(db),
    ]);
  return {
    due,
    queueLaggedOverHour: queueLagged,
    active,
    expired,
    error,
    outboxPending: pending,
    outboxLaggedOverHour: lagged,
    unknownParserKeys: enabled - claimable,
    ...engines,
  };
}

type EngineCounts = Record<
  | "programSelections"
  | "declarativeSelections"
  | "programRollbackTargets"
  | "declarativeRollbackTargets",
  number
>;

/** The rollback target is the recipe that the selected one replaced directly, as its receipt records. */
async function recipeEngineCounts(db: PrismaClient) {
  const [counts] = await db.$queryRaw<[EngineCounts]>`
    WITH draft AS NOT MATERIALIZED (
      SELECT "sourceId", revision, coalesce(recipe -> 'version' = '2'::jsonb, false) AS program
      FROM "ImporterRecipeDraft"
    )
    SELECT count(*) FILTER (WHERE selected.program)::int AS "programSelections",
      count(*) FILTER (WHERE NOT selected.program)::int AS "declarativeSelections",
      count(*) FILTER (WHERE target.program)::int AS "programRollbackTargets",
      count(*) FILTER (WHERE NOT target.program)::int AS "declarativeRollbackTargets"
    FROM "ImporterRecipeActivation" active
    JOIN draft selected ON selected."sourceId" = active."sourceId" AND selected.revision = active.revision
    LEFT JOIN "AdminAuditEntry" receipt ON receipt.action = ${recipeSelectionAction}
      AND receipt."resourceKey" = active."sourceId"
      AND receipt."afterValue" -> 'generation' = to_jsonb(active.generation)
    LEFT JOIN draft target ON target."sourceId" = active."sourceId"
      AND to_jsonb(target.revision) = receipt."beforeValue" -> 'revision'
  `;
  return counts;
}

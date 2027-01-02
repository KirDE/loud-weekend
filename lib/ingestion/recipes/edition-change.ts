import type { ImporterRecipeDraft, Prisma, PrismaClient } from "@prisma/client";
import { ZodError } from "zod";
import { AdminRequestError } from "../../admin-request-error.ts";
import { changeRecipeActivation } from "./activation.ts";
import { registerRecipeDraft, RecipeNotApplicableError } from "./drafts.ts";
import { RecipeTargetError } from "./schema.ts";
import { within } from "../../transaction-bridge.ts";

export const sourceEditionAction = "importer.source.edition.changed";

type EditionChange = {
  slug: string;
  finishedId: string;
  nextId: string;
  year: number;
  actorId: string;
  now: Date;
};

/** Let an operation that opens its own transaction run inside the caller's one. */
const nested = (tx: Prisma.TransactionClient) =>
  ({
    $transaction: (run: (client: Prisma.TransactionClient) => unknown) => run(tx),
  }) as unknown as PrismaClient;

/**
 * Register the recipe of the finished edition again for the next year. Nothing runs it before the usual
 * selection. A recipe that cannot apply to another year, for example a link pattern with the old year, has no copy.
 */
async function copyRecipe(
  tx: Prisma.TransactionClient,
  { sourceId, binding, recipe }: ImporterRecipeDraft,
  { nextId: editionId, year, actorId }: EditionChange,
) {
  const [last] = await tx.$queryRaw<[{ revision: number; binding: number }]>`
    SELECT max(revision) AS revision, max((binding->>'revision')::int) AS binding
    FROM "ImporterRecipeDraft" WHERE "sourceId" = ${sourceId}
  `;
  const revision = last.revision + 1;
  try {
    await registerRecipeDraft(
      await within(tx),
      { sourceId, editionId, actorId, draftRevision: revision },
      { ...(binding as Prisma.JsonObject), editionYear: year, revision: last.binding + 1 },
      recipe,
    );
    return revision;
  } catch (error) {
    if (
      error instanceof ZodError ||
      error instanceof RecipeTargetError ||
      error instanceof RecipeNotApplicableError
    )
      return null;
    throw error;
  }
}

/**
 * Archive the finished edition, make the next one current and move the enabled sources to it. The finished edition
 * keeps its facts, line-up and playlists. The caller holds the lock on the festival.
 */
export async function openNextEdition(tx: Prisma.TransactionClient, change: EditionChange) {
  const { slug, finishedId, nextId, year, actorId, now } = change;
  // Every playlist claim takes this lock first.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(210, hashtext(${slug}))`;
  // Same lock order as a native claim: selection, then source. The lock on a source also stops new drafts for it.
  await tx.$queryRaw`
    SELECT "sourceId" FROM "ImporterRecipeActivation"
    WHERE "sourceId" IN (SELECT id FROM "FestivalSource" WHERE "editionId" = ${finishedId})
    ORDER BY "sourceId" FOR UPDATE
  `;
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "FestivalSource" WHERE "editionId" = ${finishedId} AND enabled ORDER BY id FOR UPDATE
  `;
  const [{ busy }] = await tx.$queryRaw<[{ busy: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM "FestivalSource" WHERE "editionId" = ${finishedId}
        AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
    ) OR EXISTS (
      SELECT 1 FROM "CatalogPlaylistRefresh" WHERE "festivalSlug" = ${slug} AND status = 'RUNNING'
        AND "leaseExpiresAt" > clock_timestamp() AT TIME ZONE 'UTC'
    ) OR EXISTS (
      SELECT 1 FROM "FestivalPlaylist" playlist
      JOIN "OperationalState" covers ON covers.key = 'playlist-covers:v1:' || playlist.provider
      WHERE playlist."editionId" = ${finishedId}
        AND (covers.payload #>> ARRAY['playlists', playlist.url, 'sendingUntil'])::timestamptz > clock_timestamp()
    ) AS busy
  `;
  if (busy)
    throw new AdminRequestError(
      "concurrent_change",
      "A source check or playlist job of this festival is running. Try again when it has finished",
    );

  const sources = [];
  for (const { id: sourceId } of locked) {
    const selection = await tx.importerRecipeActivation.findUnique({ where: { sourceId } });
    const recipe = await tx.importerRecipeDraft.findFirst({
      where: { sourceId, editionId: finishedId, revision: selection?.revision ?? undefined },
      orderBy: { revision: "desc" },
    });
    if (selection?.revision)
      await changeRecipeActivation(nested(tx), {
        sourceId,
        actorId,
        reason: `The ${year} edition replaces the finished one`,
        expectedGeneration: selection.generation,
        target: null,
      });
    sources.push({ sourceId, recipe });
  }

  // The database accepts only one current edition of a festival.
  await tx.festivalEdition.update({
    where: { id: finishedId },
    data: { recordState: "ARCHIVED", snapshotAt: now },
  });
  await tx.festivalEdition.update({ where: { id: nextId }, data: { recordState: "CURRENT" } });

  const moved = [];
  for (const { sourceId, recipe } of sources) {
    // Only a claim clears an old review pin or expired lease, and nothing claims a source without a recipe.
    await tx.festivalSource.update({
      where: { id: sourceId },
      data: {
        editionId: nextId,
        editionYear: year,
        reviewPinId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        leaseRecipeRevision: null,
        leaseRecipeGeneration: null,
        leaseRecipeAttemptId: null,
      },
    });
    const revision = recipe && (await copyRecipe(tx, recipe, change));
    await tx.adminAuditEntry.create({
      data: {
        actorId,
        actorLabel: "administrator",
        action: sourceEditionAction,
        resourceKey: sourceId,
        beforeValue: { editionId: finishedId, revision: recipe?.revision ?? null },
        afterValue: { editionId: nextId, editionYear: year, revision },
      },
    });
    moved.push({ sourceId, revision });
  }
  return moved;
}

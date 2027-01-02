import type { JsonValue } from "@prisma/orm-postgres/contract-builder";
import { ZodError } from "zod";
import { AdminRequestError } from "../../admin-request-error.ts";
import type { Database, DatabaseReader, Row } from "../../database.ts";
import { changeRecipeActivation } from "./activation.ts";
import { registerRecipeDraft, RecipeNotApplicableError } from "./drafts.ts";
import { RecipeTargetError } from "./schema.ts";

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
const nested = (tx: DatabaseReader) =>
  ({
    transaction: (run: (client: DatabaseReader) => unknown) => run(tx),
  }) as unknown as Database;

/**
 * Register the recipe of the finished edition again for the next year. Nothing runs it before the usual
 * selection. A recipe that cannot apply to another year, for example a link pattern with the old year, has no copy.
 */
async function copyRecipe(
  tx: DatabaseReader,
  { sourceId, binding, recipe }: Row<"ImporterRecipeDraft">,
  { nextId: editionId, year, actorId }: EditionChange,
) {
  const revisions = tx.raw.sql`
    SELECT max(revision) AS revision, max((binding->>'revision')::int) AS binding
    FROM "ImporterRecipeDraft" WHERE "sourceId" = ${sourceId}
  `;
  const [last] = await tx.query(
    revisions.returnsRow({ revision: "pg/int4@1", binding: "pg/int4@1" }).build(),
  );
  const revision = last.revision + 1;
  try {
    await registerRecipeDraft(
      nested(tx),
      { sourceId, editionId, actorId, draftRevision: revision },
      { ...(binding as Record<string, JsonValue>), editionYear: year, revision: last.binding + 1 },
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
export async function openNextEdition(tx: DatabaseReader, change: EditionChange) {
  const { slug, finishedId, nextId, year, actorId, now } = change;
  // Every playlist claim takes this lock first.
  const playlists = tx.raw.sql`SELECT pg_advisory_xact_lock(210, hashtext(${slug}))`;
  await tx.execute(playlists.affectedCount().build());
  // Same lock order as a native claim: selection, then source. The lock on a source also stops new drafts for it.
  const { AdminAuditEntry, FestivalEdition, FestivalSource } = tx.orm.public;
  const { ImporterRecipeActivation, ImporterRecipeDraft } = tx.orm.public;
  await ImporterRecipeActivation.where((row) => row.source.some({ editionId: finishedId }))
    .orderBy((row) => row.sourceId.asc())
    .select("sourceId")
    .forUpdate()
    .all();
  const locked = await FestivalSource.where({ editionId: finishedId, enabled: true })
    .orderBy((source) => source.id.asc())
    .select("id")
    .forUpdate()
    .all();
  const running = tx.raw.sql`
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
  const [{ busy }] = await tx.query(running.returnsRow({ busy: "pg/bool@1" }).build());
  if (busy)
    throw new AdminRequestError(
      "concurrent_change",
      "A source check or playlist job of this festival is running. Try again when it has finished",
    );

  const sources = [];
  for (const { id: sourceId } of locked) {
    const selection = await ImporterRecipeActivation.where({ sourceId }).first();
    const drafts = ImporterRecipeDraft.where({ sourceId, editionId: finishedId });
    const recipe = await (
      selection?.revision ? drafts.where({ revision: selection.revision }) : drafts
    )
      .orderBy((draft) => draft.revision.desc())
      .first();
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
  await FestivalEdition.where({ id: finishedId }).updateFirst({
    recordState: "ARCHIVED",
    snapshotAt: now,
  });
  await FestivalEdition.where({ id: nextId }).updateFirst({ recordState: "CURRENT" });

  const moved = [];
  for (const { sourceId, recipe } of sources) {
    // Only a claim clears an old review pin or expired lease, and nothing claims a source without a recipe.
    await FestivalSource.where({ id: sourceId }).updateFirst({
      editionId: nextId,
      editionYear: year,
      reviewPinId: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      leaseRecipeRevision: null,
      leaseRecipeGeneration: null,
      leaseRecipeAttemptId: null,
    });
    const revision = recipe && (await copyRecipe(tx, recipe, change));
    await AdminAuditEntry.create({
      actorId,
      actorLabel: "administrator",
      action: sourceEditionAction,
      resourceKey: sourceId,
      beforeValue: { editionId: finishedId, revision: recipe?.revision ?? null },
      afterValue: { editionId: nextId, editionYear: year, revision },
    });
    moved.push({ sourceId, revision });
  }
  return moved;
}

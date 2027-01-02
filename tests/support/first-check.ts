import assert from "node:assert/strict";
import { db } from "../../lib/db.ts";
import { RecipeSelectionConflictError } from "../../lib/ingestion/recipes/activation.ts";
import { RecipeAdministratorRequiredError } from "../../lib/ingestion/recipes/drafts.ts";
import { scheduleFirstCheck } from "../../lib/ingestion/recipes/early-observation.ts";
import { earlyObservationPauseKey } from "../../lib/ingestion/recipes/early-observation-receipt.ts";
import { databaseOf } from "../../lib/database.ts";

type Scope = { sourceId: string; editionId: string };
export function firstCheckCommand({ sourceId, editionId }: Scope) {
  return {
    operation: "scheduleFirstCheck" as const,
    sourceId,
    editionId,
    revision: 1,
    generation: 1,
    reason: "Confirm the selected roster",
  };
}

/** `checkedAt` is the last healthy check, or null for a source that never ran. */
export async function assertFirstCheck(
  scope: Scope,
  actorId: string,
  checkedAt: Date | null = new Date(),
) {
  const command = firstCheckCommand(scope);
  const { sourceId } = scope;
  const where = { id: sourceId };
  const nextRunAt = new Date((checkedAt?.getTime() ?? Date.now()) + 86400_000);
  const healthy = { lastSuccessAt: checkedAt, lastAttemptAt: checkedAt, nextRunAt };
  await db.festivalSource.update({ where, data: healthy });
  const ask = () => scheduleFirstCheck(databaseOf(db), command, actorId);
  await assert.rejects(
    scheduleFirstCheck(databaseOf(db), command, "no-admin"),
    RecipeAdministratorRequiredError,
  );
  for (const change of [{ revision: 2 }, { generation: 2 }, { editionId: "other" }])
    await assert.rejects(
      scheduleFirstCheck(databaseOf(db), { ...command, ...change }, actorId),
      RecipeSelectionConflictError,
    );
  for (const data of [
    { leaseOwner: "other", leaseExpiresAt: nextRunAt },
    { lastError: "fetch_error" },
    // Without a last check, one cadence counts from the time of the request.
    { nextRunAt: new Date(nextRunAt.getTime() + (checkedAt ? 1 : 60_000)) },
  ]) {
    await db.festivalSource.update({ where, data });
    await assert.rejects(ask(), RecipeSelectionConflictError);
    await db.festivalSource.update({
      where,
      data: { ...healthy, leaseOwner: null, leaseExpiresAt: null, lastError: null },
    });
  }
  const key = earlyObservationPauseKey(sourceId);
  await db.operationalState.create({
    data: { key, payload: { retryAt: nextRunAt.toISOString() } },
  });
  await assert.rejects(ask(), RecipeSelectionConflictError);
  await db.operationalState.delete({ where: { key } });
  const [receipt, duplicate] = await Promise.all([ask(), ask()]);
  assert.equal(receipt.originalNextRunAt, nextRunAt.toISOString());
  assert.deepEqual(duplicate, receipt);
  await assert.rejects(
    scheduleFirstCheck(databaseOf(db), { ...command, reason: "Again" }, actorId),
    RecipeSelectionConflictError,
  );
  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(row.nextRunAt?.toISOString(), receipt.scheduledAt);
  assert.equal(row.lastAttemptAt?.getTime(), checkedAt?.getTime());
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId } }), 0);
  return { receipt, ask };
}

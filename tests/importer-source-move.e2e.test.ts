import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { db } from "../lib/db.ts";
import { RecipeSelectionConflictError } from "../lib/ingestion/recipes/activation.ts";
import {
  RecipeAdministratorRequiredError,
  registerRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import { moveRecipeSource, sourceMoveAction } from "../lib/ingestion/recipes/source-move.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

test("an administrator moves an idle source to its new address without touching its schedule", async (t) => {
  const key = "source-move-" + randomUUID();
  const before = "https://festival.example.test/old/article/";
  const after = "https://festival.example.test/new/article/";
  const admin = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug: key,
      name: "Synthetic moved source",
      city: "Fixture city",
      country: "Fixture country",
      countryCode: "DE",
      officialUrl: "https://festival.example.test/",
      genres: [],
      catalogOrder: 9100,
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          ticketStatus: "UNKNOWN",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const editionId = festival.editions[0].id;
  const nextRunAt = new Date(Date.now() + 86_400_000);
  const settings = {
    festivalId: festival.id,
    festivalSlug: key,
    editionId,
    editionYear: 2027,
    strategies: ["html_fallback"],
    parserKey: "html_fallback",
    refreshPolicy: "weekly",
    cadenceSeconds: 604_800,
    configurationBackfilledAt: new Date(),
  };
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      ...settings,
      url: before,
      nextRunAt,
      consecutiveFailures: 2,
      lastError: "HTTP 404",
      followLinkPattern: "^/news/\\d+/?$",
      httpEtag: "old",
      httpLastModified: "old",
    },
  });
  const other = await db.festivalSource.create({
    data: { ...settings, url: "https://festival.example.test/taken/" },
  });
  t.after(async () => {
    // Registered drafts are immutable, so the synthetic source stays in the disposable database.
    await db.festivalSource.updateMany({
      where: { id: { in: [sourceId, other.id] } },
      data: { enabled: false },
    });
    await db.$disconnect();
  });
  const command = {
    operation: "moveSource" as const,
    sourceId,
    editionId,
    expectedUrl: before,
    url: after,
    reason: "The organizer moved the article",
  };
  const where = { id: sourceId };
  const move = (change = {}) => moveRecipeSource(db, { ...command, ...change }, admin.id);

  await assert.rejects(moveRecipeSource(db, command, "no-admin"), RecipeAdministratorRequiredError);
  for (const change of [{ expectedUrl: after + "x/" }, { editionId: "other" }])
    await assert.rejects(move(change), RecipeSelectionConflictError);
  for (const url of [
    before,
    "http://festival.example.test/new/",
    "https://user:pass@festival.example.test/",
    "https://festival.example.test/?a=1",
    "https://festival.example.test/#top",
  ])
    await assert.rejects(move({ url }), { name: "ZodError" });
  await assert.rejects(move({ url: other.url }));
  for (const [change, restore] of [
    [
      { leaseOwner: "worker", leaseExpiresAt: nextRunAt },
      { leaseOwner: null, leaseExpiresAt: null },
    ],
    [{ enabled: false }, { enabled: true }],
    [{ deprecatedAt: new Date() }, { deprecatedAt: null }],
    [{ fetchUrl: after }, { fetchUrl: null }],
  ]) {
    await db.festivalSource.update({ where, data: change });
    await assert.rejects(move(), RecipeSelectionConflictError);
    await db.festivalSource.update({ where, data: restore });
  }
  const entryPath = new URL(before).pathname;
  await registerRecipeDraft(
    db,
    { sourceId, editionId, actorId: admin.id },
    {
      version: 1,
      bindingId: "source-move",
      revision: 1,
      editionYear: 2027,
      origin: new URL(before).origin,
      entryPath,
      documentPaths: [entryPath],
    },
    {
      version: 2,
      recipeId: "source-move",
      revision: 1,
      engine: RECIPE_PROGRAM_ENGINE,
      source: "function parse() { return {}; }",
    },
  );
  await db.importerRecipeActivation.create({ data: { sourceId, revision: 1, generation: 1 } });
  await assert.rejects(move(), /Deselect the recipe/);
  await db.importerRecipeActivation.update({
    where: { sourceId },
    data: { revision: null, generation: 2 },
  });
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where })).url, before);

  const receipt = await move();
  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(row.url, after);
  assert.equal(row.nextRunAt?.toISOString(), nextRunAt.toISOString());
  assert.equal(row.followLinkPattern, "^/news/\\d+/?$");
  assert.equal(row.consecutiveFailures, 2);
  assert.equal(row.lastError, "HTTP 404");
  assert.equal(row.httpEtag, null);
  assert.equal(row.httpLastModified, null);
  assert.ok(row.legacyReviewAfter);
  const audits = await db.adminAuditEntry.findMany({
    where: { action: sourceMoveAction, resourceKey: sourceId },
  });
  assert.deepEqual(
    audits.map(({ id, actorId, beforeValue, afterValue }) => ({
      id,
      actorId,
      beforeValue,
      afterValue,
    })),
    [
      {
        id: receipt.auditId,
        actorId: admin.id,
        beforeValue: { url: before, followLinkPattern: row.followLinkPattern },
        afterValue: { url: after, followLinkPattern: row.followLinkPattern },
      },
    ],
  );
  await assert.rejects(move(), RecipeSelectionConflictError);

  await move({ expectedUrl: after, clearFollowLink: true });
  const cleared = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(cleared.url, after);
  assert.equal(cleared.followLinkPattern, null);
});

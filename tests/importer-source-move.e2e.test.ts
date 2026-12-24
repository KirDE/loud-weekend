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
import {
  moveRecipeSource,
  registerRecipeSource,
  sourceMoveAction,
  sourceRegisterAction,
} from "../lib/ingestion/recipes/source-move.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

test.after(() => db.$disconnect());

/** A fixture festival with a current 2027 edition and an administrator. */
async function fixture(name: string) {
  const key = `${name}-${randomUUID()}`;
  const admin = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const edition = { status: "TBA", ticketStatus: "UNKNOWN", completeness: "TBA" } as const;
  const sourceUpdatedAt = new Date();
  const festival = await db.festival.create({
    data: {
      slug: key,
      name: "Synthetic source",
      city: "Fixture city",
      country: "Fixture country",
      countryCode: "DE",
      officialUrl: "https://festival.example.test/",
      genres: [],
      catalogOrder: 9100,
      editions: {
        create: [
          { ...edition, sourceUpdatedAt, year: 2027, recordState: "CURRENT" },
          { ...edition, sourceUpdatedAt, year: 2026, recordState: "ARCHIVED" },
        ],
      },
    },
    include: { editions: { orderBy: { year: "desc" } } },
  });
  return { key, admin, festival, editions: festival.editions };
}

test("an administrator moves an idle source to its new address without touching its schedule", async (t) => {
  const { key, admin, festival, editions } = await fixture("source-move");
  const before = "https://festival.example.test/old/article/";
  const after = "https://festival.example.test/new/article/";
  const editionId = editions[0].id;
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
    await assert.rejects(move(change), /No source has this ID, edition and address/);
  for (const url of [
    before,
    "http://festival.example.test/new/",
    "https://user:pass@festival.example.test/",
    "https://festival.example.test/?a=1",
    "https://festival.example.test/#top",
  ])
    await assert.rejects(move({ url }), { name: "ZodError" });
  await assert.rejects(move({ url: other.url }), /Another source of the festival/);
  for (const [reason, change, restore] of [
    [
      "Source has a live lease or no current edition",
      { leaseOwner: "worker", leaseExpiresAt: nextRunAt },
      { leaseOwner: null, leaseExpiresAt: null },
    ],
    ["Source is disabled", { enabled: false }, { enabled: true }],
    ["Source is deprecated", { deprecatedAt: new Date() }, { deprecatedAt: null }],
    ["Source has a fetch override", { fetchUrl: after }, { fetchUrl: null }],
  ] as const) {
    await db.festivalSource.update({ where, data: change });
    await assert.rejects(move(), new RecipeSelectionConflictError(reason));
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

  // Only a claim lifts the pin of a check that ended in review, and no deselected source is claimed.
  const attempt = { sourceId, revision: 1, generation: 1, claimedAt: new Date() };
  const pin = () => db.recipeAttemptPin.create({ data: { id: randomUUID(), ...attempt } });
  const { id: reviewPinId } = await pin();
  await db.festivalSource.update({ where, data: { reviewPinId } });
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
  assert.equal(row.reviewPinId, null);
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
        beforeValue: {
          url: before,
          followLinkPattern: row.followLinkPattern,
          reviewPinId,
          leaseRecipeAttemptId: null,
        },
        afterValue: { url: after, followLinkPattern: row.followLinkPattern },
      },
    ],
  );
  await assert.rejects(move(), RecipeSelectionConflictError);

  // A worker that stopped before the recipe was deselected leaves its claim behind.
  const { id: leaseRecipeAttemptId } = await pin();
  const claim = {
    leaseOwner: "stopped-worker",
    leaseExpiresAt: new Date(Date.now() + 60_000),
    leaseRecipeAttemptId,
    leaseRecipeRevision: 1,
    leaseRecipeGeneration: 1,
  };
  await db.festivalSource.update({ where, data: claim });
  await assert.rejects(move({ expectedUrl: after, clearFollowLink: true }), /live lease/);
  const expired = new Date(Date.now() - 60_000);
  await db.festivalSource.update({ where, data: { leaseExpiresAt: expired } });
  await move({ expectedUrl: after, clearFollowLink: true });
  const cleared = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(cleared.url, after);
  assert.equal(cleared.followLinkPattern, null);
  for (const key of Object.keys(claim) as (keyof typeof claim)[]) assert.equal(cleared[key], null);
});

test("an administrator registers a page of the current edition once, without a fetch or parser", async (t) => {
  const { key, admin, festival, editions } = await fixture("source-register");
  const [{ id: editionId }, { id: archivedId }] = editions;
  const url = "https://festival.example.test/news/";
  t.after(() => db.festivalSource.deleteMany({ where: { festivalSlug: key } }));
  const command = {
    operation: "registerSource" as const,
    festivalSlug: key,
    editionId,
    url,
    refreshPolicy: "every_3_days" as const,
    reason: "The organizer opened a news page",
  };
  const register = (change = {}, actorId = admin.id) =>
    registerRecipeSource(db, { ...command, ...change }, actorId);

  await assert.rejects(register({}, "no-admin"), RecipeAdministratorRequiredError);
  for (const change of [{ editionId: archivedId }, { festivalSlug: "other-festival" }])
    await assert.rejects(register(change), RecipeSelectionConflictError);
  for (const change of [
    { url: "http://festival.example.test/" },
    { url: url + "?page=1" },
    { refreshPolicy: "hourly" },
    { reason: " " },
    { parserKey: "json_ld_event" },
  ])
    await assert.rejects(register(change), { name: "ZodError" });
  const where = { festivalSlug: key };
  assert.equal(await db.festivalSource.count({ where }), 0);

  const started = Date.now();
  const receipt = await register();
  const row = await db.festivalSource.findUniqueOrThrow({ where: { id: receipt.sourceId } });
  assert.equal(row.enabled, true);
  assert.equal(row.festivalId, festival.id);
  assert.equal(row.editionId, editionId);
  assert.equal(row.editionYear, 2027);
  assert.equal(row.parserKey, "manual_review");
  assert.equal(row.cadenceSeconds, 259_200);
  assert.equal(row.lastAttemptAt, null);
  assert.ok(row.nextRunAt && row.nextRunAt.getTime() >= started + 259_200_000);
  assert.deepEqual(await register(), receipt, "a retry returns the registered source");
  await assert.rejects(register({ refreshPolicy: "daily" }), RecipeSelectionConflictError);
  assert.deepEqual(await db.festivalSource.findMany({ where }), [row]);
  const audits = await db.adminAuditEntry.findMany({
    where: { action: sourceRegisterAction, resourceKey: row.id },
  });
  assert.deepEqual(
    audits.map(({ id, actorId, afterValue, metadata }) => ({ id, actorId, afterValue, metadata })),
    [
      {
        id: receipt.auditId,
        actorId: admin.id,
        afterValue: { url, refreshPolicy: "every_3_days" },
        metadata: { festivalSlug: key, editionId, reason: command.reason },
      },
    ],
  );
  await db.festivalSource.update({ where: { id: row.id }, data: { enabled: false } });
  await assert.rejects(register(), RecipeSelectionConflictError, "a retired source stays retired");
});

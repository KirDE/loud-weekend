import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { adminSnapshot } from "../lib/admin-store.ts";
import { readFreshnessEvidence } from "../lib/catalog/freshness.ts";
import { db } from "./support/db.ts";
import { dueWorkerHealth } from "../lib/ingestion/due-health.ts";
import { markDeprecatedSources } from "../lib/ingestion/lease.ts";
import { RecipeSelectionConflictError } from "../lib/ingestion/recipes/activation.ts";
import {
  RecipeAdministratorRequiredError,
  registerRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import {
  enableRecipeSource,
  moveRecipeSource,
  registerRecipeSource,
  retireRecipeSource,
  sourceCadenceAction,
  sourceEnableAction,
  sourceMoveAction,
  sourceRegisterAction,
  sourceRetireAction,
} from "../lib/ingestion/recipes/source-move.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { stageCandidate } from "./support/staged-candidate.ts";

// This module is plain JavaScript without types, so its path is not resolved by the typecheck.
const reviewQueueModule: string = "../lib/ingestion/review-queue.mjs";
const { readReviewQueue } = await import(reviewQueueModule);

requireLocalDisposableDatabase(process.env.DATABASE_URL);

test.after(() => db.$disconnect());

/** A fixture festival with a current 2027 edition and an administrator. */
async function fixture(name: string) {
  const key = `${name}-${randomUUID().replaceAll("-", "")}`;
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
  const move = (change = {}) =>
    moveRecipeSource(databaseOf(db), { ...command, ...change }, admin.id);

  await assert.rejects(
    moveRecipeSource(databaseOf(db), command, "no-admin"),
    RecipeAdministratorRequiredError,
  );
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
    databaseOf(db),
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
    registerRecipeSource(databaseOf(db), { ...command, ...change }, actorId);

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

test("an administrator retires a replaced source, but the last one only with a confirmation", async (t) => {
  const { key, admin, festival, editions } = await fixture("source-retire");
  const [{ id: editionId }, { id: archivedId }] = editions;
  const page = (path: string) => `https://festival.example.test/${path}/`;
  t.after(() =>
    // Registered drafts are immutable, so the synthetic sources stay in the disposable database.
    db.festivalSource.updateMany({ where: { festivalSlug: key }, data: { enabled: false } }),
  );
  const register = async (path: string) => {
    const { sourceId, url } = await registerRecipeSource(
      databaseOf(db),
      {
        operation: "registerSource",
        festivalSlug: key,
        editionId,
        url: page(path),
        refreshPolicy: "daily",
        reason: "The organizer opened a page",
      },
      admin.id,
    );
    return { sourceId, expectedUrl: url };
  };
  const old = await register("old");
  const { sourceId } = old;
  const reason = "The organizer opened a new page";
  const retire = (change = {}, actorId = admin.id) =>
    retireRecipeSource(
      databaseOf(db),
      { operation: "retireSource", editionId, reason, ...old, ...change },
      actorId,
    );
  const fetchedAt = new Date().toISOString();
  await stageCandidate(db, {
    schemaVersion: 1,
    festivalSlug: key,
    sourceUrl: old.expectedUrl,
    fetchedAt,
    changes: [],
    publishable: false,
    reviewReasons: ["Ambiguous"],
    candidate: {
      schemaVersion: 1,
      festivalSlug: key,
      sourceUrl: old.expectedUrl,
      fetchedAt,
      observedEditionYears: [2027],
      warnings: [],
      evidence: [],
    },
  });
  const history = () =>
    db.ingestionAttempt.findMany({
      where: { recipeCapture: { sourceId } },
      include: { candidate: true, recipeCapture: true },
    });
  const stored = await history();
  assert.equal(stored.length, 1);

  await db.importerRecipeActivation.create({ data: { sourceId, revision: 1, generation: 1 } });
  await assert.rejects(retire({}, "no-admin"), RecipeAdministratorRequiredError);
  await assert.rejects(retire({ reason: " " }), { name: "ZodError" });
  await assert.rejects(retire(), /Deselect the recipe before retiring its source/);
  await db.importerRecipeActivation.update({
    where: { sourceId },
    data: { revision: null, generation: 2 },
  });
  for (const change of [{ expectedUrl: page("other") }, { editionId: archivedId }])
    await assert.rejects(retire(change), /No source has this ID, edition and address/);

  // The last check failed after one that ended in review. The replacement is healthy.
  const { id: reviewPinId } = await db.recipeAttemptPin.create({
    data: { id: randomUUID(), sourceId, revision: 1, generation: 1, claimedAt: new Date() },
  });
  await db.festivalSource.update({
    where: { id: sourceId },
    data: { reviewPinId, consecutiveFailures: 1, deprecatedAt: new Date() },
  });
  const lastSource = new RecipeSelectionConflictError(
    "This is the last enabled source of a current edition. Set confirmLastSource to retire it",
  );
  await assert.rejects(retire(), lastSource);
  const replacement = await register("new");
  const lease = (leaseExpiresAt: Date | null) =>
    db.festivalSource.update({
      where: { id: sourceId },
      data: { leaseOwner: leaseExpiresAt && "stopped-worker", leaseExpiresAt },
    });
  await lease(new Date(Date.now() + 60_000));
  await assert.rejects(retire(), new RecipeSelectionConflictError("Source has a live lease"));
  await lease(new Date(Date.now() - 60_000));

  const listed = async () => {
    const { checksByEdition } = await readFreshnessEvidence(databaseOf(db), new Date());
    const { entries } = await readReviewQueue(databaseOf(db), { limit: 100 });
    const { sourceHealth } = await adminSnapshot();
    return {
      overdue: checksByEdition.get(editionId)?.some(({ stale }) => stale),
      awaitsRecipe: entries.some(
        (entry: { source?: { id: string } }) => entry.source?.id === sourceId,
      ),
      diagnostics: sourceHealth.some(({ id }) => id === sourceId),
    };
  };
  const { unknownParserKeys } = await dueWorkerHealth(databaseOf(db));
  assert.deepEqual(await listed(), { overdue: true, awaitsRecipe: true, diagnostics: true });
  const receipt = await retire();
  assert.deepEqual(await listed(), { overdue: false, awaitsRecipe: false, diagnostics: false });
  assert.equal((await dueWorkerHealth(databaseOf(db))).unknownParserKeys, unknownParserKeys - 1);
  assert.deepEqual(await history(), stored);
  const row = await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  assert.equal(row.enabled, false);
  for (const field of ["reviewPinId", "leaseOwner", "leaseExpiresAt"] as const)
    assert.equal(row[field], null);
  await assert.rejects(retire(), new RecipeSelectionConflictError("Source is disabled"));
  const audit = (resourceKey: string) =>
    db.adminAuditEntry.findMany({
      where: { action: sourceRetireAction, resourceKey },
      select: { id: true, actorId: true, beforeValue: true, afterValue: true, metadata: true },
    });
  assert.deepEqual(await audit(sourceId), [
    {
      id: receipt.auditId,
      actorId: admin.id,
      beforeValue: {
        url: old.expectedUrl,
        enabled: true,
        reviewPinId,
        leaseRecipeAttemptId: null,
      },
      afterValue: { url: old.expectedUrl, enabled: false },
      metadata: { editionId, reason, lastSource: false },
    },
  ]);

  // Two requests at the same time cannot switch off the last two sources without a confirmation.
  const other = await register("other");
  await Promise.allSettled([retire(replacement), retire(other)]);
  const enabled = await db.festivalSource.findMany({ where: { festivalSlug: key, enabled: true } });
  assert.equal(enabled.length, 1);
  const last = { sourceId: enabled[0].id, expectedUrl: enabled[0].url };
  await assert.rejects(retire(last), lastSource);
  await retire({ ...last, confirmLastSource: true });
  assert.deepEqual(
    (await audit(last.sourceId)).map(({ metadata }) => metadata),
    [{ editionId, reason, lastSource: true }],
  );

  // An archived edition needs no more checks.
  const archived = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: key,
      editionId: archivedId,
      editionYear: 2026,
      url: page("2026"),
      strategies: ["manual_review"],
      refreshPolicy: "archived",
    },
  });
  await retire({ sourceId: archived.id, expectedUrl: archived.url, editionId: archivedId });
});

test("an administrator switches a disabled source on again with a new cadence", async (t) => {
  const { key, admin, festival, editions } = await fixture("source-enable");
  const [{ id: editionId }, { id: archivedId }] = editions;
  const url = "https://festival.example.test/";
  // A home page that was stored without a parser and failed before it was switched off.
  const before = {
    refreshPolicy: "archived",
    cadenceSeconds: 2_592_000,
    nextRunAt: null,
    consecutiveFailures: 1,
    failureStartedAt: new Date(Date.now() - 60 * 86_400_000),
    deprecatedAt: new Date(Date.now() - 30 * 86_400_000),
    lastError: "fetch_error",
  };
  const settings = {
    ...before,
    festivalId: festival.id,
    festivalSlug: key,
    strategies: ["manual_review"],
    parserKey: "manual_review",
    configurationBackfilledAt: new Date(),
    enabled: false,
  };
  const { id: sourceId } = await db.festivalSource.create({
    data: { ...settings, url, editionId, editionYear: 2027 },
  });
  const archived = await db.festivalSource.create({
    data: { ...settings, url: url + "2026/", editionId: archivedId, editionYear: 2026 },
  });
  const where = { id: sourceId };
  // Recipe drafts are immutable, so the synthetic sources stay in the disposable database.
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const command = {
    operation: "enableSource" as const,
    sourceId,
    editionId,
    expectedUrl: url,
    refreshPolicy: "every_3_days" as const,
    reason: "The home page shows the dates",
  };
  const enable = (change = {}, actorId = admin.id) =>
    enableRecipeSource(databaseOf(db), { ...command, ...change }, actorId);
  const register = () =>
    registerRecipeSource(
      databaseOf(db),
      {
        operation: "registerSource",
        festivalSlug: key,
        editionId,
        url,
        refreshPolicy: command.refreshPolicy,
        reason: command.reason,
      },
      admin.id,
    );
  const select = (revision: number | null) =>
    db.importerRecipeActivation.upsert({
      where: { sourceId },
      create: { sourceId, revision, generation: 1 },
      update: { revision },
    });

  await assert.rejects(
    register(),
    new RecipeSelectionConflictError("Source is disabled. Use enableSource"),
  );
  await assert.rejects(enable({}, "no-admin"), RecipeAdministratorRequiredError);
  for (const change of [{ refreshPolicy: "hourly" }, { reason: " " }])
    await assert.rejects(enable(change), { name: "ZodError" });
  for (const change of [{ expectedUrl: url + "other/" }, { editionId: archivedId }])
    await assert.rejects(enable(change), /No source has this ID, edition and address/);
  const blocked = new RecipeSelectionConflictError("Source has a live lease or no current edition");
  await assert.rejects(
    enable({ sourceId: archived.id, editionId: archivedId, expectedUrl: archived.url }),
    blocked,
  );
  const lease = { leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60_000) };
  await db.festivalSource.update({ where, data: lease });
  await assert.rejects(enable(), blocked);
  await db.festivalSource.update({ where, data: { leaseOwner: null, leaseExpiresAt: null } });
  await db.importerRecipeDraft.create({
    data: { sourceId, revision: 1, editionId, binding: {}, recipe: {} },
  });
  await select(1);
  await assert.rejects(enable(), /Deselect the recipe before enabling its source/);
  await select(null);
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where })).enabled, false);

  const started = Date.now();
  const receipt = await enable();
  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual(receipt, { sourceId, url, nextRunAt: row.nextRunAt, auditId: receipt.auditId });
  assert.equal(row.enabled, true);
  assert.equal(row.refreshPolicy, "every_3_days");
  assert.equal(row.cadenceSeconds, 259_200);
  assert.ok(row.nextRunAt && row.nextRunAt.getTime() >= started + 259_200_000);
  // The old failure neither marks the edition as overdue nor deprecates the source again.
  await markDeprecatedSources(databaseOf(db));
  const { checksByEdition } = await readFreshnessEvidence(databaseOf(db), new Date());
  assert.deepEqual(checksByEdition.get(editionId), [{ editionId, checkedAt: null, stale: false }]);
  const audits = await db.adminAuditEntry.findMany({
    where: { action: sourceEnableAction, resourceKey: sourceId },
    select: { id: true, actorId: true, beforeValue: true, afterValue: true, metadata: true },
  });
  assert.deepEqual(audits, [
    {
      id: receipt.auditId,
      actorId: admin.id,
      beforeValue: {
        ...before,
        url,
        enabled: false,
        failureStartedAt: before.failureStartedAt.toISOString(),
        deprecatedAt: before.deprecatedAt.toISOString(),
        reviewPinId: null,
        leaseRecipeAttemptId: null,
      },
      afterValue: {
        url,
        enabled: true,
        refreshPolicy: "every_3_days",
        cadenceSeconds: 259_200,
        nextRunAt: row.nextRunAt.toISOString(),
      },
      metadata: { editionId, reason: command.reason },
    },
  ]);

  // The source now equals a registered one. A repeated request changes nothing, even with a recipe.
  assert.equal((await register()).sourceId, sourceId);
  await select(1);
  assert.deepEqual(await enable(), receipt);
  await assert.rejects(
    enable({ refreshPolicy: "daily" }),
    new RecipeSelectionConflictError("Source is enabled with another refresh policy"),
  );
  await select(null);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: sourceEnableAction, resourceKey: sourceId },
    }),
    1,
  );
});

test("an administrator changes the cadence of a selected source without losing review or retry state", async (t) => {
  const { key, admin, editions } = await fixture("source-cadence");
  const [{ id: editionId }, { id: archivedId }] = editions;
  const reason = "Renew day ticket evidence before it expires";
  const { sourceId, url } = await registerRecipeSource(
    databaseOf(db),
    {
      operation: "registerSource",
      festivalSlug: key,
      editionId,
      url: "https://festival.example.test/tickets/",
      refreshPolicy: "weekly",
      reason,
    },
    admin.id,
  );
  const where = { id: sourceId };
  // The immutable draft keeps the synthetic source in the disposable database.
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  await db.importerRecipeDraft.create({
    data: { sourceId, revision: 1, editionId, binding: {}, recipe: {} },
  });
  const selection = await db.importerRecipeActivation.create({
    data: { sourceId, revision: 1, generation: 1 },
  });
  const lastAttemptAt = new Date(Date.now() - 86_400_000);
  const { id: reviewPinId } = await db.recipeAttemptPin.create({
    data: { id: randomUUID(), sourceId, revision: 1, generation: 1, claimedAt: lastAttemptAt },
  });
  const afterDays = (days: number) => new Date(lastAttemptAt.getTime() + days * 86_400_000);
  const before = await db.festivalSource.update({
    where,
    data: {
      reviewPinId,
      lastAttemptAt,
      lastSuccessAt: lastAttemptAt,
      updatedAt: lastAttemptAt,
      nextRunAt: afterDays(7),
    },
  });

  // Exercise the administrator route with a real session and a synthetic cookie jar.
  const cookies = new Map<string, { value: string }>();
  Object.assign(globalThis, { testCookies: cookies });
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== "next/headers") return nextResolve(specifier, context);
      const source = "export const cookies = async () => globalThis.testCookies";
      return { url: `data:text/javascript,${source}`, shortCircuit: true };
    },
  });
  const allowed = process.env.ADMIN_EMAILS;
  t.after(async () => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, "testCookies");
    if (allowed === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = allowed;
    await db.session.deleteMany({ where: { userId: admin.id } });
  });
  const { POST } = await import("../app/api/admin/importer-recipes/route.ts");
  const endpoint = new URL(
    "/api/admin/importer-recipes/",
    process.env.APP_URL ?? "https://app.example.test",
  );
  const command = {
    operation: "changeSourceCadence",
    sourceId,
    editionId,
    expectedUrl: url,
    expectedRefreshPolicy: "weekly",
    refreshPolicy: "every_3_days",
    reason,
  };
  const post = (change = {}) =>
    POST(
      new Request(endpoint, {
        method: "POST",
        headers: { origin: endpoint.origin },
        body: JSON.stringify({ ...command, ...change }),
      }),
    );
  assert.equal((await post()).status, 401);
  const value = newSessionToken();
  await db.session.create({
    data: { userId: admin.id, tokenHash: sessionTokenHash(value), expiresAt: afterDays(2) },
  });
  cookies.set(SESSION_COOKIE, { value });
  process.env.ADMIN_EMAILS = "";
  assert.equal((await post()).status, 403);
  process.env.ADMIN_EMAILS = admin.email;
  const response = await post();
  assert.equal(response.status, 200);
  const receipt = await response.json();
  const read = () => db.festivalSource.findUniqueOrThrow({ where });
  const changed = {
    refreshPolicy: "every_3_days",
    cadenceSeconds: 259_200,
    nextRunAt: afterDays(3),
  };
  assert.deepEqual(receipt, {
    sourceId,
    url,
    ...changed,
    nextRunAt: changed.nextRunAt.toISOString(),
    auditId: receipt.auditId,
  });
  assert.deepEqual(await read(), { ...before, ...changed });
  assert.deepEqual(await (await post()).json(), receipt);
  assert.deepEqual(
    await db.importerRecipeActivation.findUnique({ where: { sourceId } }),
    selection,
  );
  const audits = () =>
    db.adminAuditEntry.findMany({
      where: { resourceKey: sourceId, action: sourceCadenceAction },
      select: { id: true, actorId: true, beforeValue: true, afterValue: true, metadata: true },
    });
  assert.deepEqual(await audits(), [
    {
      id: receipt.auditId,
      actorId: admin.id,
      beforeValue: {
        refreshPolicy: "weekly",
        cadenceSeconds: 604_800,
        nextRunAt: afterDays(7).toISOString(),
      },
      afterValue: { ...changed, nextRunAt: changed.nextRunAt.toISOString() },
      metadata: { editionId, url, reason },
    },
  ]);

  const daily = { expectedRefreshPolicy: "every_3_days", refreshPolicy: "daily" };
  for (const change of [{ refreshPolicy: "hourly" }, { reason: " " }, { nextRunAt: null }])
    assert.equal((await post(change)).status, 400);
  for (const change of [
    { expectedUrl: url + "other" },
    { editionId: archivedId },
    { refreshPolicy: "daily" },
  ])
    assert.equal((await post(change)).status, 409);
  for (const data of [
    { enabled: false },
    { enabled: true, deprecatedAt: new Date() },
    { deprecatedAt: null, leaseOwner: "worker", leaseExpiresAt: afterDays(2) },
  ]) {
    const blocked = await db.festivalSource.update({ where, data });
    assert.equal((await post(daily)).status, 409);
    assert.deepEqual(await read(), blocked);
  }
  assert.equal((await audits()).length, 1);
  const failed = await db.festivalSource.update({
    where,
    data: {
      leaseOwner: null,
      leaseExpiresAt: null,
      reviewPinId: null,
      lastAttemptAt: new Date(),
      consecutiveFailures: 4,
      failureStartedAt: lastAttemptAt,
      lastError: "fetch_error",
      nextRunAt: afterDays(4),
    },
  });
  assert.equal((await post(daily)).status, 200);
  assert.deepEqual(await read(), { ...failed, refreshPolicy: "daily", cadenceSeconds: 86_400 });

  // A deferred fetch can leave a retry deadline without recording a failure.
  const deferred = await db.festivalSource.update({
    where,
    data: {
      ...changed,
      nextRunAt: afterDays(6),
      lastAttemptAt,
      consecutiveFailures: 0,
      failureStartedAt: null,
      lastError: null,
    },
  });
  assert.equal((await post(daily)).status, 200);
  assert.deepEqual(await read(), { ...deferred, refreshPolicy: "daily", cadenceSeconds: 86_400 });
});

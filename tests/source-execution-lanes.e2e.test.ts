import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { publishIngestionResult } from "../lib/catalog/publication.ts";
import { db } from "../lib/db.ts";
import { dueWorkerHealth } from "../lib/ingestion/due-health.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  readActiveStoredRecipe,
} from "../lib/ingestion/recipes/activation.ts";
import { previewRecipeDraft, registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { createIngestionRun, persistAttempt } from "../lib/ingestion/repository.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";
import {
  listConfiguredSources,
  listLegacyConfiguredSources,
  sourceParserKey,
} from "../lib/sources/repository.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

test("one DB selection fences legacy CLI, stale writes and unsupported fallback", async (t) => {
  const slug = "retired-source-" + randomUUID();
  const origin = `https://${slug}.example.test`;
  const url = origin + "/";
  const year = 2027;
  const now = new Date();
  const actor = await db.user.create({ data: { email: slug + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Test festival",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year,
      status: "TBA",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "TBA",
      sourceUpdatedAt: now,
    },
  });
  await db.artist.create({
    data: {
      slug,
      name: "Fixture Artist",
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const legacy = { strategies: ["json_ld_event"], parserKey: "json_ld_event" };
  const source = await db.festivalSource.create({
    data: {
      ...legacy,
      festivalSlug: slug,
      festivalId: festival.id,
      editionId: edition.id,
      editionYear: year,
      url,
      configurationBackfilledAt: now,
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      enabled: true,
    },
  });
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const available = await listLegacyConfiguredSources(db, slug);
  assert.equal(available.length, 1);
  const [collected] = available;
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  const captures = [
    {
      url,
      observedAt: now.toISOString(),
      format: "html" as const,
      body: "<article><h1>2027</h1><p>Fixture Artist</p></article>",
    },
  ];
  for (const revision of [1, 2]) {
    await registerRecipeDraft(
      db,
      scope,
      {
        version: 1,
        revision,
        bindingId: "source-lane",
        editionYear: year,
        origin,
        entryPath: "/",
        documentPaths: ["/"],
      },
      {
        version: 1,
        revision,
        recipeId: "source-lane",
        steps: [
          {
            id: "entry",
            access: { kind: "entry" },
            format: "html",
            edition: { kind: "html", selector: "h1" },
            fields: { lineup: { kind: "html", selector: "p" } },
          },
        ],
      },
    );
  }
  const first = {
    ...scope,
    expectedGeneration: 0,
    target: { revision: 1, captures },
    reason: "Select first recipe",
  };
  await changeRecipeActivation(db, first);
  assert.deepEqual(await listLegacyConfiguredSources(db, slug), []);
  assert.equal((await listConfiguredSources(db, slug))[0].id, source.id);
  const runCount = await db.ingestionRun.count();
  const child = spawnSync(
    process.execPath,
    [
      "scripts/ingest-festivals.mjs",
      `--slug=${slug}`,
      "--force",
      "--publish",
      "--fixture=missing-local-test-input",
    ],
    {
      encoding: "utf8",
      timeout: 30000,
      env: {
        ...process.env,
        INTERNAL_API_SECRET: "",
        NOTIFICATION_EVENTS_URL: "",
        APP_URL: "",
        NOTIFICATION_DELIVERY_REQUIRED: "",
      },
    },
  );
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /No configured legacy sources/);
  assert.equal(await db.ingestionRun.count(), runCount);

  const run = await createIngestionRun(db, {
    trigger: "MANUAL",
    totalSources: 1,
    sourceCommit: "test",
  });
  await assert.rejects(
    persistAttempt(db, {
      legacySource: collected,
      runId: run.id,
      festivalSlug: slug,
      requestedUrl: url,
      durationMs: 1,
      startedAt: now,
      endedAt: new Date(),
      error: "fixture",
    }),
    /no longer allows legacy ingestion/,
  );
  assert.equal(await db.ingestionAttempt.count({ where: { runId: run.id } }), 0);
  const result: IngestionResult = {
    schemaVersion: 1,
    festivalSlug: slug,
    sourceUrl: url,
    fetchedAt: now.toISOString(),
    candidate: {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl: url,
      fetchedAt: now.toISOString(),
      observedEditionYears: [year],
      evidence: [],
      warnings: [],
    },
    changes: [],
    publishable: true,
    reviewReasons: [],
  };
  await assert.rejects(
    publishIngestionResult(db, {
      legacySource: collected,
      attemptId: randomUUID(),
      sourceCommit: "test",
      result,
    }),
    /no longer allows legacy ingestion/,
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);

  const originalReceipt = await findRecipeActivationReceipt(db, first);
  assert(originalReceipt);
  const before = await dueWorkerHealth(db, now);
  const obsolete = { strategies: ["official_markup"], parserKey: `official_markup:${slug}` };
  await db.festivalSource.update({ where, data: obsolete });
  assert.throws(
    () => sourceParserKey({ festivalSlug: slug, strategies: ["official_markup"] }),
    /Unknown official parser/,
  );
  assert.equal((await listConfiguredSources(db, slug))[0].parserKey, obsolete.parserKey);
  assert.equal((await dueWorkerHealth(db, now)).unknownParserKeys, before.unknownParserKeys);
  await assert.rejects(
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 1,
      target: null,
      reason: "Attempt missing legacy fallback",
    }),
    /no supported legacy parser/,
  );
  assert.equal(
    (await db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId: source.id } }))
      .revision,
    1,
  );
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    target: { revision: 2, captures },
    reason: "Select next DB recipe",
  });
  await changeRecipeActivation(db, {
    ...first,
    expectedGeneration: 2,
    reason: "Roll back to first DB recipe",
  });
  const selected = await db.$transaction((tx) => readActiveStoredRecipe(tx, source.id, "preview"));
  assert.equal(selected?.revision, 1);
  assert.deepEqual(await findRecipeActivationReceipt(db, first), originalReceipt);
  const historical = await previewRecipeDraft(db, { sourceId: source.id, revision: 2 }, captures);
  assert("observations" in historical);
  assert.deepEqual(historical.observations.lineup?.value, ["Fixture Artist"]);

  await db.festivalSource.update({ where, data: legacy });
  assert.deepEqual(
    await changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 3,
      target: null,
      reason: "Restore available legacy execution",
    }),
    { sourceId: source.id, generation: 4, revision: null },
  );
  const [returnedLegacy] = await listLegacyConfiguredSources(db, slug);
  assert.equal(returnedLegacy.parserKey, collected.parserKey);
  assert.equal(returnedLegacy.legacySelectionGeneration, 4);
  const newAttempt = {
    runId: run.id,
    festivalSlug: slug,
    requestedUrl: url,
    durationMs: 1,
    startedAt: new Date(),
    endedAt: new Date(),
    error: "fixture",
  };
  await assert.rejects(
    persistAttempt(db, { ...newAttempt, legacySource: collected }),
    /no longer allows legacy ingestion/,
  );
  await assert.rejects(
    publishIngestionResult(db, {
      legacySource: collected,
      attemptId: randomUUID(),
      sourceCommit: "test",
      result,
    }),
    /no longer allows legacy ingestion/,
  );
  assert.equal(await db.ingestionAttempt.count({ where: { runId: run.id } }), 0);
  await persistAttempt(db, { ...newAttempt, legacySource: returnedLegacy });
  assert.equal(await db.ingestionAttempt.count({ where: { runId: run.id } }), 1);
});

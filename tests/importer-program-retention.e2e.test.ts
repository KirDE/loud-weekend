import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Prisma } from "@prisma/client";
import { OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";

import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import {
  purgeExpiredRecipeCaptureBodies,
  readProgramCaptureEvidence,
} from "../lib/ingestion/recipes/capture-store.ts";
import type { CaptureAcquisition } from "../lib/ingestion/recipes/capture.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { readEarlyObservationPause } from "../lib/ingestion/recipes/early-observation-receipt.ts";
import {
  lineupReviewEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { reviewRecipeLineupEvent } from "../lib/ingestion/recipes/review-lineup.ts";
import { MAX_DOCUMENT_BYTES, recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const rawCaptureMarker = "UNREVIEWED_GUEST_DEBUG_HTML";
const editionYear = 2027;
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const continuationText = "More artists will be announced.";
const artistPathPrefix = "/acts/";
const secondsPerDay = 86400;
const weeklyCadence = 7 * secondsPerDay;

async function selectedFixture(t: TestContext, cadenceSeconds = secondsPerDay) {
  const key = randomUUID();
  const origin = `https://retention-${key}.example.test`;
  const url = origin + "/";
  const admin = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      name: "Program retention",
      slug: key,
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: editionYear,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "AVAILABLE",
      sourceUpdatedAt: new Date(0),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear,
      url,
      enabled: true,
      strategies: ["official_markup"],
      parserKey: "official_markup",
      configurationBackfilledAt: new Date(),
      refreshPolicy: cadenceSeconds === weeklyCadence ? "weekly" : "daily",
      cadenceSeconds,
      nextRunAt: new Date(Date.now() + 3600000),
    },
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  t.after(() => db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } }));
  const artistName = `Fixture Act ${key.slice(0, 8).replaceAll(/[0-9]/g, "x")}`;
  const body = `<!doctype html><head><link rel="canonical" href="${url}"></head><body>
    <p class="dates">7 - 10 July 2027</p><main><h1>Festival 2027</h1>
    <p class="note">${continuationText}</p><div class="acts">
    <a href="/acts/fixture">${artistName}</a></div></main></body>`;
  const binding = recipeBinding.parse({
    version: 1,
    revision: 1,
    bindingId: "retained-lineup",
    editionYear,
    origin,
    entryPath: "/",
    documentPaths: ["/"],
  });
  const captures = [
    { body, url, format: "html" as const, observedAt: new Date(Date.now() - 1000).toISOString() },
  ];
  const prior = {
    version: 1,
    revision: 1,
    recipeId: "retention-prior",
    steps: [
      {
        id: "entry",
        access: { kind: "entry" },
        format: "html",
        section: "main",
        edition: { kind: "html", selector: "h1", yearAffixes: { before: "Festival ", after: "" } },
        fields: { lineup: { kind: "html", selector: "a" } },
        lineupLinkInterval: {
          dateSelector: ".dates",
          dateLabel: { daySeparator: " - ", monthPrefix: " ", monthName: "July", monthNumber: 7 },
          linkContainer: ".acts",
          artistPathPrefix,
          continuationSelector: ".note",
          continuationText,
        },
      },
    ],
  };
  await registerRecipeDraft(db, scope, binding, prior);
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    target: { revision: 1, captures },
    reason: "Select equivalent prior lineup",
  });
  const recipe = {
    version: 2,
    revision: 2,
    recipeId: "retained-program",
    engine: RECIPE_PROGRAM_ENGINE,
    source: `
      function parse(input) {
        const [doc] = input.documents;
        const $ = cheerio.load(doc.body);
        const anchor = $("main a");
        const href = anchor.attr("href");
        const label = anchor.text();
        const rangeText = $(".dates").text();
        const [, first, last] = /^(\\d+) - (\\d+) July 2027$/.exec(rangeText);
        const startDate = "2027-07-" + first.padStart(2, "0");
        const endDate = "2027-07-" + last.padStart(2, "0");
        return {
          ...(doc.body.includes("${rawCaptureMarker}") ? {debug: doc.body} : {}),
          candidate: {
            schemaVersion: 1, festivalSlug: "${festival.slug}", sourceUrl:doc.url, fetchedAt:doc.observedAt,
            evidence: ["startDate","endDate","lineup"].map((field) => ({
              field, sourceUrl:doc.url, observedAt:doc.observedAt
            })), warnings:[], observedEditionYears:[2027], startDate, endDate,
            lineup:[label], artistListMode:"additive", lineupScope:"announcement",
          },
          sourceProof: {
            document: doc.stepId, scope: "main", heading: {selector:"h1", text:$("h1").text()},
            continuation: {selector:".note", text:$(".note").text()},
            interval:{selector:".dates", startDate, endDate, cardCount:1, rangeText},
            items:[{value:label, href, url:new URL(href,doc.url).href}]
          }
        };
      }
    `,
  };
  const registered = await registerRecipeDraft(db, { ...scope, draftRevision: 2 }, binding, recipe);
  assert("auditId" in registered);
  const baseline = await readRecipeCatalogueContext(db, edition.id, 3);
  const acquisition: [CaptureAcquisition] = [
    {
      requestedUrl: url,
      finalUrl: url,
      status: 200,
      redirects: [],
      contentType: "text/html",
    },
  ];
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const seal = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const projected = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert(projected.status === "parsed");
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    reason: "Select verified executable lineup",
    target: {
      revision: 2,
      captures,
      programEvidence: {
        version: 1,
        registrationAuditId: registered.auditId,
        programSha256: seal.manifest.programSha256,
        outputSha256: jsonDigest(projected.value),
        baselineSha256: jsonDigest(baseline),
        manifestSha256: seal.sha256,
        acquisition,
        expiresAt,
        allowedFields: ["lineup"],
        artistPathPrefix,
        continuationText,
      },
    },
  });

  const claim = async () => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const active = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120000,
    });
    assert(active?.pin.program);
    return active;
  };
  const run = (active: Awaited<ReturnType<typeof claim>>, html = body) =>
    executeDueRecipe(
      db,
      active,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (requested) => {
        assert.equal(requested, url);
        return Object.defineProperty(
          new Response(html, { headers: { "content-type": "text/html" } }),
          "url",
          { value: url },
        );
      },
    );
  return { body, scope, artistName, claim, run };
}

test("rejected raw output and its source body expire, leaving the typed repair failure", async (t) => {
  const f = await selectedFixture(t);
  const claim = await f.claim();
  const body = f.body + `<!-- ${rawCaptureMarker} -->`;
  assert.deepEqual(await f.run(claim, body), { status: "failed", reason: "parser_error" });
  const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { pinId: claim.pin.attemptId },
  });
  assert.equal(run.expiresAt.getTime() - run.recordedAt.getTime(), (weeklyCadence - 3600) * 1000);
  assert(!JSON.stringify(run.manifest).includes(rawCaptureMarker));
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  assert(manifest?.version === 3);
  assert.deepEqual(manifest.programResult?.outcome, {
    status: "failed",
    reason: "programCandidateOutOfScope",
  });

  const key = { id: run.id, actorId: f.scope.actorId };
  const retained = await db.$transaction((tx) =>
    readProgramCaptureEvidence(tx, key, new Date().toISOString()),
  );
  assert(retained.status === "verified" && retained.programResult.status === "parsed");
  assert.equal(retained.captures[0].body, body);
  assert.equal(retained.programResult.value.debug, body);
  const expiresAt = run.expiresAt.toISOString();
  assert.deepEqual(await purgeExpiredRecipeCaptureBodies(db, key, expiresAt), { count: 2 });
  assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: run.id } }), 0);
  assert.deepEqual(await db.importerRecipeCaptureRun.findUnique({ where: { id: run.id } }), run);
  assert.deepEqual(await db.$transaction((tx) => readProgramCaptureEvidence(tx, key, expiresAt)), {
    status: "unavailable",
    reason: "expired",
  });
  const failed = await db.adminAuditEntry.findMany({
    where: { resourceKey: f.scope.sourceId, action: "ingestion.recipe.program-failed" },
  });
  assert.equal(failed.length, 1);
  assert(!JSON.stringify(failed).includes(rawCaptureMarker));
  assert.equal(await db.ingestionAttempt.count({ where: { recipeCaptureId: run.id } }), 0);
});

test("a page that already belongs to the next year prepares that edition while its parser fails", async (t) => {
  const f = await selectedFixture(t);
  const excerpt = "Program retention 5 - 8 July 2028";
  const body = `<main><h1>Program retention</h1><p>5 - 8 July 2028</p></main>`;
  assert.deepEqual(await f.run(await f.claim(), body), {
    status: "failed",
    reason: "parser_error",
  });
  const { festivalSlug: slug, url } = await db.festivalSource.findUniqueOrThrow({
    where: { id: f.scope.sourceId },
  });
  const prepared = await db.festivalSubmission.findMany({
    where: { officialUrl: url },
    include: { audit: { where: { action: "FOLLOW_ON_EDITION_STAGED" } } },
  });
  assert.deepEqual(
    prepared.map(({ editionYear, status, audit }) => [editionYear, status, audit[0].detail]),
    [[2028, "PENDING", { slug, evidenceUrl: url, excerpt }]],
  );
});

test("the verified weekly control is readable at the actual next due date and expires on day eight", async (t) => {
  const f = await selectedFixture(t, weeklyCadence);
  const claim = await f.claim();
  assert.deepEqual(await f.run(claim), { status: "reviewPending" });
  const [run, source] = await Promise.all([
    db.importerRecipeCaptureRun.findUniqueOrThrow({ where: { pinId: claim.pin.attemptId } }),
    db.festivalSource.findUniqueOrThrow({ where: { id: f.scope.sourceId } }),
  ]);
  assert(source.nextRunAt && source.lastSuccessAt);
  assert.equal(source.nextRunAt.getTime() - source.lastSuccessAt.getTime(), weeklyCadence * 1000);
  const key = { id: run.id, actorId: f.scope.actorId };
  const nextDue = source.nextRunAt.toISOString();
  const retained = await db.$transaction((tx) => readProgramCaptureEvidence(tx, key, nextDue));
  assert(retained.status === "verified", JSON.stringify(retained));
  assert.equal(retained.captures[0].body, f.body);
  assert.equal(
    run.expiresAt.getTime() - Date.parse(retained.captures[0].observedAt),
    8 * secondsPerDay * 1000,
  );
  assert.deepEqual(await purgeExpiredRecipeCaptureBodies(db, key, nextDue), { count: 0 });

  const justBeforeExpiry = new Date(run.expiresAt.getTime() - 1).toISOString();
  const expiresAt = run.expiresAt.toISOString();
  assert.equal(
    (await db.$transaction((tx) => readProgramCaptureEvidence(tx, key, justBeforeExpiry))).status,
    "verified",
  );
  assert.deepEqual(await db.$transaction((tx) => readProgramCaptureEvidence(tx, key, expiresAt)), {
    status: "unavailable",
    reason: "expired",
  });
  assert.deepEqual(await purgeExpiredRecipeCaptureBodies(db, key, expiresAt), { count: 2 });
  assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: run.id } }), 0);
});

test("coherent native date drift retains the ordinary failed-run expiry", async (t) => {
  const f = await selectedFixture(t, weeklyCadence);
  const claim = await f.claim();
  const drift = f.body.replace("7 - 10 July 2027", "8 - 11 July 2027");
  assert.deepEqual(await f.run(claim, drift), { status: "failed", reason: "parser_error" });
  const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { pinId: claim.pin.attemptId },
  });
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  assert(manifest?.version === 3 && manifest.programResult?.outcome.status === "lineup");
  assert.equal(run.expiresAt.getTime() - run.recordedAt.getTime(), (weeklyCadence - 3600) * 1000);
  assert.deepEqual(
    await purgeExpiredRecipeCaptureBodies(
      db,
      { id: run.id, actorId: f.scope.actorId },
      run.expiresAt.toISOString(),
    ),
    { count: 2 },
  );
});

test("the approved lineup receipt replays exactly after both capture payloads are purged", async (t) => {
  const f = await selectedFixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    update: {},
    create: { id: OPERATOR_ID, email: "retention-operator@example.test", role: "ADMIN" },
  });
  const claim = await f.claim();
  assert.deepEqual(await f.run(claim), { status: "reviewPending" });
  const stored = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { pinId: claim.pin.attemptId },
  });
  const manifest = readSealedRecipeManifest(stored.manifest, stored.manifestSha256);
  assert(manifest?.version === 3);
  assert.deepEqual(manifest.programResult?.outcome, { status: "lineup", dateSelector: ".dates" });
  assert(!JSON.stringify(stored.manifest).includes(f.artistName));
  const queued = await readRecipeImportEvent(db, claim.pin.attemptId);
  assert(queued);
  const event = lineupReviewEvent.parse((await prepareRecipeImportEvent(db, queued)).event);
  const inspected = await reviewRecipeLineupEvent(db, {
    actorId: OPERATOR_ID,
    operation: "inspectLineupEvent",
    event,
  });
  assert(inspected.status === "ready");
  const command = {
    actorId: OPERATOR_ID,
    operation: "approveLineupEvent" as const,
    event,
    proofSha256: inspected.proof.proofSha256,
  };
  const receipt = await reviewRecipeLineupEvent(db, command);
  assert(receipt.status === "approved" && receipt.publicationId);
  const key = { id: stored.id, actorId: f.scope.actorId };
  assert.deepEqual(await purgeExpiredRecipeCaptureBodies(db, key, stored.expiresAt.toISOString()), {
    count: 2,
  });
  assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: stored.id } }), 0);
  assert.deepEqual(await reviewRecipeLineupEvent(db, command), receipt);
  assert.equal(await db.catalogPublication.count({ where: { id: receipt.publicationId } }), 1);
});

test("a full source defers without losing evidence or blocking another program", async (t) => {
  const f = await selectedFixture(t);
  const minimum = 32 * 1024;
  const quota = 160 * 1024 * 1024;
  const [usage] = await db.$queryRaw<{ charged: bigint }[]>`
    SELECT COALESCE(SUM(GREATEST(octet_length(body.body), ${minimum}::integer)), 0) AS charged
    FROM "ImporterRecipeCaptureBody" body
    JOIN "ImporterRecipeCaptureRun" run ON run.id = body."runId"
    WHERE run."sourceId" = ${f.scope.sourceId}
  `;
  let room = quota - Number(usage.charged) - minimum;
  const rows = [];
  while (room >= minimum) {
    const length = Math.min(room, MAX_DOCUMENT_BYTES);
    rows.push({ id: randomUUID(), length });
    room -= length;
  }
  assert(rows.length > 0);
  const now = new Date();
  const ids = rows.map(({ id }) => id);
  const manifestSha256 = "0".repeat(64);
  // These bodies also fill the global quota, so remove those of an aborted run first.
  const removeQuotaRows = () =>
    db.importerRecipeCaptureBody.deleteMany({ where: { run: { manifestSha256 } } });
  await removeQuotaRows();
  t.after(removeQuotaRows);
  const quotaRows = [
    db.importerRecipeCaptureRun.createMany({
      data: ids.map((id) => ({
        id,
        sourceId: f.scope.sourceId,
        revision: 1, // The selected program cannot reset its source budget by replacing a recipe.
        recordedBy: f.scope.actorId,
        recordedAt: new Date(now.getTime() - 1000),
        expiresAt: now,
        manifest: {},
        manifestSha256,
      })),
    }),
    // Synthetic occupancy for quota accounting. Build the bytes in the disposable database.
    db.$executeRaw`
      INSERT INTO "ImporterRecipeCaptureBody" ("runId", position, body)
      SELECT id, 0, convert_to(repeat('x', bytes), 'UTF8')
      FROM (VALUES ${Prisma.join(rows.map(({ id, length }) => Prisma.sql`(${id}::text, ${length}::integer)`))})
        AS fixture(id, bytes)
    `,
  ];
  // On a busy machine these rows take longer than the default limit of 5 seconds.
  await db.$transaction(quotaRows, { timeout: 30_000 });
  const claim = await f.claim();
  // This leaves room for either small row alone. The result and the input cannot both fit.
  assert(room >= 0 && room < minimum);
  const where = { run: { sourceId: f.scope.sourceId } };
  const existingBodies = await db.importerRecipeCaptureBody.count({ where });
  const source = () => db.festivalSource.findUniqueOrThrow({ where: { id: f.scope.sourceId } });
  const before = await source();
  assert.deepEqual(await f.run(claim), { status: "deferred", reason: "captureQuota" });
  const after = await source();
  assert(after.nextRunAt && after.nextRunAt > new Date());
  assert.equal(
    await readEarlyObservationPause(db, f.scope.sourceId, new Date()),
    after.nextRunAt.toISOString(),
  );
  assert.equal(after.leaseOwner, null);
  assert.equal(after.leaseRecipeAttemptId, null);
  assert.equal(after.reviewPinId, null);
  assert.deepEqual(after.lastSuccessAt, before.lastSuccessAt);
  assert.deepEqual(after.lastAttemptAt, before.lastAttemptAt);
  assert.equal(after.consecutiveFailures, before.consecutiveFailures);
  assert.equal(after.lastError, before.lastError);
  assert.equal(
    await db.importerRecipeCaptureRun.count({ where: { pinId: claim.pin.attemptId } }),
    0,
  );
  assert.equal(await db.importerRecipeCaptureBody.count({ where }), existingBodies);
  assert.equal(await readRecipeImportEvent(db, claim.pin.attemptId), null);
  const control = await db.importerRecipeCaptureBody.findFirstOrThrow({
    where: { run: { sourceId: f.scope.sourceId, revision: 2, pinId: null } },
  });
  assert.equal(Buffer.from(control.body).toString("utf8"), f.body);
  const other = await selectedFixture(t);
  assert.deepEqual(await other.run(await other.claim()), { status: "reviewPending" });
  assert.equal(await db.importerRecipeCaptureBody.count({ where }), existingBodies);
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { db } from "../lib/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import type { CaptureAcquisition } from "../lib/ingestion/recipes/capture.ts";
import {
  purgeExpiredRecipeCaptureBodies,
  RECIPE_WORKER_LABEL,
} from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { readRecipeImportEvent } from "../lib/ingestion/recipes/import-event.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { readSealedProgramDateObservation } from "../lib/ingestion/recipes/program-review-preview.ts";
import type { ProgramSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import {
  approveDateIntervalReview,
  inspectDateIntervalReview,
} from "../lib/ingestion/recipes/review-date-interval.ts";
import { inspectLinkedAdmissionReview } from "../lib/ingestion/recipes/review-linked-admission.ts";
import { inspectStagedRecipeReview } from "../lib/ingestion/recipes/review-preflight.ts";
import type { RecipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  recipeSourceAuthorityKey,
  type RecipeSourceAuthorityReview,
} from "../lib/ingestion/recipes/source-authority.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const cadenceSeconds = 604_800;
const editionYear = 2027;
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const dates = "7th – 10th July 2027";
const changed = "8th – 11th July 2027";

async function fixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "program-date-" + randomUUID();
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/official/";
  const binding: RecipeBinding = {
    version: 1,
    revision: 1,
    bindingId: "protected-date-program",
    editionYear,
    origin,
    entryPath: "/official/",
    documentPaths: ["/official/"],
  };
  const admin = await db.user.create({ data: { email: slug + "@example.test", role: "ADMIN" } });
  const editor = await db.user.create({
    data: { email: slug + "-editor@example.test", role: "EDITOR" },
  });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Program date fixture",
      country: "Germany",
      countryCode: "DE",
      officialUrl: origin,
      genres: [],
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
      sourceUpdatedAt: new Date("2026-01-01"),
      ticketStatus: "AVAILABLE",
      ticketsUrl: origin + "/tickets",
    },
  });
  const artist = await db.artist.create({
    data: {
      slug,
      name: "Existing Artist",
      aliases: ["Canonical Artist"],
      genres: [],
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
    },
  });
  await db.lineupEntry.create({
    data: {
      editionId: edition.id,
      artistId: artist.id,
      position: 0,
      billing: "HEADLINER",
      status: "ANNOUNCED",
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear,
      url,
      strategies: ["official_markup"],
      parserKey: "official_markup",
      refreshPolicy: "weekly",
      cadenceSeconds,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const baseline = () => readRecipeCatalogueContext(db, edition.id, 4);
  const state = () => db.festivalSource.findUniqueOrThrow({ where });
  const html = (primary: string, secondary = primary) =>
    '<head><link rel="canonical" href="' +
    url +
    '"></head><body>' +
    '<header><p class="dates">' +
    primary +
    "</p></header>" +
    '<nav><p class="dates">' +
    secondary +
    "</p></nav></body>";
  t.after(() =>
    db.$transaction(async (tx) => {
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin } });
      await tx.festivalSource.update({ where, data: { enabled: false } });
    }),
  );

  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: [
      "function parse(input) {",
      "  const doc = input.documents[0];",
      '  const [, statement, first, last] = /<p class="dates">((\\d+)th – (\\d+)th July 2027)<\\/p>/.exec(doc.body);',
      '  const startDate = "2027-07-" + first.padStart(2, "0");',
      '  const endDate = "2027-07-" + last.padStart(2, "0");',
      "  return {",
      "    candidate: {",
      "      schemaVersion: 1, festivalSlug: " +
        JSON.stringify(slug) +
        ", sourceUrl:doc.url, fetchedAt:doc.observedAt,",
      '      evidence: ["startDate","endDate"].map(field=>({field, sourceUrl:doc.url, observedAt:doc.observedAt})),',
      "      warnings: [], observedEditionYears: [2027], startDate, endDate,",
      "    },",
      "    sourceProof: {",
      '      document: doc.stepId, interval: {startDate, endDate, witnesses: ["header", "nav"].map(selector => ({',
      '        kind: "visible", scope: {selector}, selector: ".dates", format: "englishOrdinalRange",',
      '        template: "{range} {year}", statement,',
      "      }))},",
      "    },",
      "  };",
      "}",
    ].join("\n"),
  };
  const registered = await registerRecipeDraft(db, scope, binding, recipe);
  assert("auditId" in registered);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    validateStoredRecipeDraft(binding, recipe, 1),
  );
  const approveScope = (fields: RecipeSourceAuthorityReview["fields"] = ["startDate", "endDate"]) =>
    recordRecipeSourceAuthority(db, {
      sourceId: source.id,
      revision: 1,
      actorId: admin.id,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        legacyCommitSha: "1".repeat(40),
        inventoryEvidenceSha256: "2".repeat(64),
        transport: "directEntry",
        fields,
        effects: ["publication", "dateMovedNotification"],
      },
    });
  const { id: authorityAuditId } = await approveScope();
  const captures = [
    {
      url,
      body: html(dates),
      format: "html" as const,
      observedAt: new Date(Date.now() - 3_000).toISOString(),
    },
  ];
  const acquisition: [CaptureAcquisition] = [
    { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
  ];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const result = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert(result.status === "parsed", JSON.stringify(result));
  const programEvidence: ProgramSelectionEvidence = {
    version: 1,
    registrationAuditId: registered.auditId,
    authorityAuditId,
    allowedFields: ["startDate", "endDate"],
    expiresAt,
    acquisition,
    programSha256: sealed.manifest.programSha256,
    manifestSha256: sealed.sha256,
    baselineSha256: migrationDigest(await baseline()),
    outputSha256: migrationDigest(result.value),
  };
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Confirm the unchanged edition dates",
    target: { revision: 1, captures, programEvidence },
  });
  async function observe(body: string) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const requests: string[] = [];
    const result = await executeDueRecipe(
      db,
      lease,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (target, options) => {
        assert.equal(target, url);
        assert.equal(options?.redirect, "manual");
        requests.push(target);
        return Object.defineProperty(
          new Response(body, {
            status: 200,
            headers: { "content-type": "text/html" },
          }),
          "url",
          { value: url },
        );
      },
    );
    assert.deepEqual(requests, [url]);
    assert.equal(await readRecipeImportEvent(db, lease.pin.attemptId), null);
    const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: lease.pin.attemptId },
      include: { stagedAttempt: { include: { candidate: true } } },
    });
    return { result, run, state: await state(), lease };
  }
  async function stage() {
    const probe = await observe(html(changed));
    assert.deepEqual(probe.result, { status: "reviewPending" });
    const candidate = probe.run.stagedAttempt?.candidate;
    assert(candidate);
    assert.equal(candidate.reviewState, "PENDING");
    assert.equal(candidate.publishable, false);
    const key = {
      candidateId: candidate.id,
      captureId: probe.run.id,
      manifestSha256: probe.run.manifestSha256,
      actorId: admin.id,
    };
    const plan = await inspectDateIntervalReview(db, key);
    assert(plan.status === "ready", JSON.stringify(plan));
    const command = {
      candidateId: candidate.id,
      actorId: admin.id,
      intent: plan.intent,
      confirmDateCorrection: true,
    };
    return { ...probe, key, plan, command };
  }
  return {
    slug,
    url,
    edition,
    source,
    editor,
    scope,
    binding,
    recipe,
    baseline,
    state,
    approveScope,
    observe,
    html,
    stage,
  };
}

test("ordinary date no-op keeps anchored cadence; a protected correction survives capture cleanup", async (t) => {
  const f = await fixture(t);
  const before = await f.baseline();
  const quiet = await f.observe(f.html(dates));
  assert.deepEqual(quiet.result, { status: "unchanged" });
  assert.deepEqual(quiet.lease.catalogueContext, before);
  const quietAttempt = quiet.run.stagedAttempt;
  assert(quietAttempt);
  assert.equal(quietAttempt.status, "UNCHANGED");
  assert.equal(quietAttempt.candidate, null);
  assert.equal(quietAttempt.requestedUrl, f.url);
  assert.equal(quietAttempt.finalUrl, f.url);
  assert.equal(quietAttempt.httpStatus, 200);
  assert.equal(quiet.state.reviewPinId, null);
  assert.equal(
    quiet.state.nextRunAt!.getTime() - quiet.state.lastSuccessAt!.getTime(),
    cadenceSeconds * 1000,
  );
  const manifest = readSealedRecipeManifest(quiet.run.manifest, quiet.run.manifestSha256);
  const dateObservation = readSealedProgramDateObservation(manifest);
  assert(dateObservation);
  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: "ingestion.recipe.acknowledge-dates", target: quietAttempt.id },
  });
  assert.equal(audit.actorLabel, RECIPE_WORKER_LABEL);
  assert.deepEqual(audit.metadata, {
    captureId: quiet.run.id,
    manifestSha256: quiet.run.manifestSha256,
    attemptPinId: quiet.lease.pin.attemptId,
    expectedYear: editionYear,
    dateObservation,
  });
  assert.deepEqual(await f.baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);

  const staged = await f.stage();
  assert.equal(staged.plan.requiresDateCorrection, true);
  assert.equal(staged.plan.observation.primaryStatement, changed);
  assert.deepEqual(await f.baseline(), before);
  assert.equal((await inspectStagedRecipeReview(db, staged.key)).status, "pendingMatch");
  assert.equal((await inspectLinkedAdmissionReview(db, staged.key)).status, "blocked");
  assert.deepEqual(
    await approveDateIntervalReview(db, { ...staged.command, confirmDateCorrection: false }),
    { status: "blocked", reason: "dateCorrectionConfirmationRequired" },
  );
  await assert.rejects(
    approveDateIntervalReview(db, { ...staged.command, actorId: f.editor.id }),
    /administrator/,
  );
  assert.deepEqual(
    await approveDateIntervalReview(db, {
      ...staged.command,
      intent: { ...staged.command.intent, decisionSha256: "0".repeat(64) },
    }),
    { status: "blocked", reason: "intentMismatch" },
  );

  const newer = await db.editionProvenance.create({
    data: {
      editionId: f.edition.id,
      field: "endDate",
      url: f.url,
      checkedAt: new Date(Date.now() + 60_000),
      note: "A newer official observation",
    },
  });
  assert.deepEqual(await approveDateIntervalReview(db, staged.command), {
    status: "blocked",
    reason: "dateFreshnessStale",
  });
  await db.editionProvenance.delete({ where: { id: newer.id } });

  const terminal = await approveDateIntervalReview(db, staged.command);
  assert(terminal.status === "approved" && terminal.publicationId, JSON.stringify(terminal));
  assert.deepEqual(await f.baseline(), {
    ...before,
    startDate: "2027-07-08",
    endDate: "2027-07-11",
  });
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: terminal.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(publication.fields, ["startDate", "endDate"]);
  assert.deepEqual(publication.affectedArtistIds, []);
  assert.equal(publication.lineupChanged, false);
  assert.equal(publication.playlistRefresh, null);
  assert.equal(publication.notificationOutbox.length, 2);
  assert(
    publication.notificationOutbox.every(
      ({ event }) =>
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "FESTIVAL_DATE_MOVED",
    ),
  );
  assert.equal(await db.editionProvenance.count({ where: { editionId: f.edition.id } }), 2);
  assert.deepEqual(await f.state(), staged.state);

  assert.deepEqual(
    await purgeExpiredRecipeCaptureBodies(
      db,
      { id: staged.run.id, actorId: staged.key.actorId },
      staged.run.expiresAt.toISOString(),
    ),
    { count: 2 },
  );
  await f.approveScope(["startDate", "endDate", "lineup"]);
  assert.deepEqual(await approveDateIntervalReview(db, staged.command), terminal);
  assert.equal((await inspectDateIntervalReview(db, staged.key)).status, "approved");
  assert.equal((await inspectStagedRecipeReview(db, staged.key)).status, "approved");
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 1);
});

test("a completed date candidate loses authority after a new wider source scope is recorded", async (t) => {
  const f = await fixture(t);
  const before = await f.baseline();
  const staged = await f.stage();
  await f.approveScope(["startDate", "endDate", "lineup"]);
  assert.deepEqual(await inspectDateIntervalReview(db, staged.key), {
    status: "blocked",
    reason: "dateSourceScopeIncomplete",
  });
  assert.deepEqual(await approveDateIntervalReview(db, staged.command), {
    status: "blocked",
    reason: "dateSourceScopeIncomplete",
  });
  assert.deepEqual(await f.baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
  assert.equal(await db.editionProvenance.count({ where: { editionId: f.edition.id } }), 0);
});

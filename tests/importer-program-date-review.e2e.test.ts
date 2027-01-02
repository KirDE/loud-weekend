import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import {
  MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  sha256Text,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import {
  readProgramCaptureEvidence,
  RECIPE_WORKER_LABEL,
} from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  dateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
  type RecipeDispatchEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { readSealedProgramDateObservation } from "../lib/ingestion/recipes/program-review-preview.ts";
import type { ProgramSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import {
  approveDateIntervalReview,
  inspectDateIntervalReview,
} from "../lib/ingestion/recipes/review-date-interval.ts";
import { inspectStagedRecipeReview } from "../lib/ingestion/recipes/review-preflight.ts";
import type { RecipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  recipeSourceAuthorityAction,
  recipeSourceAuthorityKey,
  type RecipeSourceAuthorityReview,
} from "../lib/ingestion/recipes/source-authority.ts";
import { dropCaptureBodies } from "./support/capture-bodies.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { sourceCheckedAt } from "./support/source-check.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const cadenceSeconds = 604_800;
const editionYear = 2027;
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const dates = "7th – 10th July 2027";
const changed = "8th – 11th July 2027";

async function fixture(t: TestContext, parserKey = "official_markup") {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "program-date-" + randomUUID().replaceAll("-", "");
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
      strategies: [parserKey],
      parserKey,
      refreshPolicy: "weekly",
      cadenceSeconds,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const baseline = () => readRecipeCatalogueContext(databaseOf(db), edition.id, 4);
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
  const registered = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
  assert("auditId" in registered);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    validateStoredRecipeDraft(binding, recipe, 1),
  );
  const approveScope = (fields: RecipeSourceAuthorityReview["fields"] = ["startDate", "endDate"]) =>
    recordRecipeSourceAuthority(databaseOf(db), {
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
    baselineSha256: jsonDigest(await baseline()),
    outputSha256: jsonDigest(result.value),
  };
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Confirm the unchanged edition dates",
    target: { revision: 1, captures, programEvidence },
  });
  async function observe(body: string) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const requests: string[] = [];
    const result = await executeDueRecipe(
      databaseOf(db),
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
    const event = await readRecipeImportEvent(databaseOf(db), lease.pin.attemptId);
    const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: lease.pin.attemptId },
      include: { stagedAttempt: { include: { candidate: true } } },
    });
    return { result, run, state: await state(), lease, event };
  }
  async function stage() {
    const probe = await observe(html(changed));
    assert.deepEqual(probe.result, { status: "reviewPending" });
    assert.equal(probe.event?.profile, "dates");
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
    const plan = await inspectDateIntervalReview(databaseOf(db), key);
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
    authorityAuditId,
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
  assert.equal(quiet.event, null);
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
  assert.equal(
    quiet.run.expiresAt.getTime() - Date.parse(dateObservation.observedAt),
    MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
  );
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
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), quietAttempt.endedAt);

  const staged = await f.stage();
  assert.deepEqual(await sourceCheckedAt(db, f.edition.id), quietAttempt.endedAt);
  assert.equal(staged.plan.requiresDateCorrection, true);
  assert.equal(staged.plan.observation.primaryStatement, changed);
  assert.deepEqual(await f.baseline(), before);
  assert.equal(
    (await inspectStagedRecipeReview(databaseOf(db), staged.key)).status,
    "pendingMatch",
  );
  assert.deepEqual(
    await approveDateIntervalReview(databaseOf(db), {
      ...staged.command,
      confirmDateCorrection: false,
    }),
    { status: "blocked", reason: "dateCorrectionConfirmationRequired" },
  );
  await assert.rejects(
    approveDateIntervalReview(databaseOf(db), { ...staged.command, actorId: f.editor.id }),
    /administrator/,
  );
  assert.deepEqual(
    await approveDateIntervalReview(databaseOf(db), {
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
  assert.deepEqual(await approveDateIntervalReview(databaseOf(db), staged.command), {
    status: "blocked",
    reason: "dateFreshnessStale",
  });
  await db.editionProvenance.delete({ where: { id: newer.id } });

  const terminal = await approveDateIntervalReview(databaseOf(db), staged.command);
  assert(terminal.status === "approved" && terminal.publicationId, JSON.stringify(terminal));
  assert.deepEqual(
    await sourceCheckedAt(db, f.edition.id),
    staged.run.stagedAttempt?.endedAt,
    "the check time is the end of the run, not the approval",
  );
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
  assert.equal(publication.notificationOutbox.length, 1);
  assert(
    publication.notificationOutbox.every(
      ({ event }) =>
        typeof event === "object" &&
        event !== null &&
        "type" in event &&
        event.type === "FESTIVAL_DATE_MOVED",
    ),
  );
  // Two notes from the confirming check and two from the correction.
  assert.equal(await db.editionProvenance.count({ where: { editionId: f.edition.id } }), 4);
  assert.deepEqual(await f.state(), staged.state);

  assert.deepEqual(await dropCaptureBodies(db, staged.run.id), { count: 2 });
  await f.approveScope(["startDate", "endDate", "lineup"]);
  assert.deepEqual(await approveDateIntervalReview(databaseOf(db), staged.command), terminal);
  assert.equal((await inspectDateIntervalReview(databaseOf(db), staged.key)).status, "approved");
  assert.equal((await inspectStagedRecipeReview(databaseOf(db), staged.key)).status, "approved");
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 1);
});

test("a check that confirms the published dates stores its evidence once and moves its time", async (t) => {
  const f = await fixture(t);
  const notes = () =>
    db.editionProvenance.findMany({
      where: { editionId: f.edition.id },
      orderBy: { field: "asc" },
      select: { field: true, url: true, note: true, checkedAt: true },
    });
  const check = async () => {
    const { result, run } = await f.observe(f.html(dates));
    assert.deepEqual(result, { status: "unchanged" });
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    const observation = readSealedProgramDateObservation(manifest);
    assert(observation);
    const checkedAt = new Date(observation.observedAt);
    return ["endDate", "startDate"].map((field) => ({ field, url: f.url, note: "", checkedAt }));
  };
  assert.deepEqual(await notes(), []);
  const first = await check();
  assert.deepEqual(await notes(), first);
  const second = await check();
  assert(second[0].checkedAt > first[0].checkedAt);
  assert.deepEqual(await notes(), second);
  await f.stage();
  assert.deepEqual(await notes(), second, "a pending correction confirms nothing");
});

test("Clawdbie reviews an exact date event, explicitly confirms the correction and replays its receipt", async (t) => {
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  const f = await fixture(t, "html_fallback");
  const baseline = await f.baseline();
  const staged = await f.stage();
  assert(staged.event?.profile === "dates");
  assert.equal(staged.state.reviewPinId, staged.event.attemptId);
  assert.equal(staged.event.completedAt, staged.state.lastSuccessAt?.toISOString());
  assert.equal(
    staged.state.nextRunAt!.getTime() - staged.state.lastSuccessAt!.getTime(),
    cadenceSeconds * 1000,
  );
  const event = dateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), staged.event)).event,
  );
  const outboxKey = "import-date-review-v1-recipe-" + event.attemptId;
  const dateOutbox = await db.operationalState.findUniqueOrThrow({ where: { key: outboxKey } });
  const legacyRows = await db.$queryRaw<{ key: string }[]>`
    SELECT key FROM "OperationalState"
    WHERE key LIKE 'import-event-%' AND key = ${outboxKey} AND payload->>'status' = 'pending'
  `;
  assert.deepEqual(legacyRows, []);
  assert.deepEqual(
    await prepareRecipeImportEvent(databaseOf(db), staged.event, new Date(), {
      outboxKey: "import-event-recipe-" + event.attemptId,
    }),
    { reason: "contract_mismatch" },
  );
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  const key = { ...staged.key, actorId: OPERATOR_ID };
  assert.deepEqual(await inspectDateIntervalReview(databaseOf(db), staged.key, event), {
    status: "blocked",
    reason: "eventMismatch",
  });
  const foreign = { ...event, generation: event.generation + 1 };
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), foreign), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(await inspectDateIntervalReview(databaseOf(db), key, foreign), {
    status: "blocked",
    reason: "eventMismatch",
  });
  for (const tampered of [
    { ...event, captureId: randomUUID() },
    { ...event, manifestSha256: "0".repeat(64) },
    { ...event, candidateId: "foreign" },
    { ...event, sourceId: "foreign" },
  ]) {
    assert.deepEqual(await verifyDispatchEvent(databaseOf(db), tampered), {
      ready: false,
      obsolete: true,
    });
    assert.equal(
      (await inspectDateIntervalReview(databaseOf(db), key, tampered)).status,
      "blocked",
    );
  }
  const plan = await inspectDateIntervalReview(databaseOf(db), key, event);
  assert(plan.status === "ready" && "witnesses" in plan && plan.witnesses);
  assert.deepEqual(
    plan.witnesses.map(({ scope, statement }) => [scope?.selector, statement]),
    [
      ["header", changed],
      ["nav", changed],
    ],
  );
  assert.deepEqual(plan.before, { startDate, endDate });
  assert.deepEqual(plan.intent, staged.plan.intent);
  assert.deepEqual(await f.baseline(), baseline);
  const command = { ...key, event, intent: plan.intent, confirmDateCorrection: true };
  assert.deepEqual(
    await approveDateIntervalReview(databaseOf(db), { ...command, confirmDateCorrection: false }),
    {
      status: "blocked",
      reason: "dateCorrectionConfirmationRequired",
    },
  );
  assert.deepEqual(
    await approveDateIntervalReview(databaseOf(db), {
      ...command,
      intent: { ...command.intent, decisionSha256: "0".repeat(64) },
    }),
    { status: "blocked", reason: "intentMismatch" },
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);

  const sent: RecipeDispatchEvent[] = [];
  // Quality runs several suites on this DB. Exercise only this fixture's row.
  await db.operationalState.update({
    where: { key: outboxKey },
    data: { updatedAt: new Date(0) },
  });
  const previousReceiver = await drainImportEvents(
    databaseOf(db),
    async (outgoing) => {
      sent.push(outgoing);
      throw new Error("Old receiver rejects the unknown date event");
    },
    1,
  );
  assert.equal(previousReceiver.failed, 1);
  assert.deepEqual([...sent], [event]);
  const deferred = await db.operationalState.findUniqueOrThrow({ where: { key: outboxKey } });
  assert.equal(deferred.leaseOwner, null);
  assert.equal(deferred.leaseExpiresAt, null);
  assert.deepEqual(deferred.payload, {
    ...(dateOutbox.payload as object),
    notBefore: (deferred.payload as { notBefore: string }).notBefore,
  });
  assert(
    (deferred.payload as { notBefore: string }).notBefore >
      (dateOutbox.payload as { notBefore: string }).notBefore,
  );
  assert.equal(
    await db.operationalState.count({ where: { key: "import-dispatch-" + event.eventId } }),
    0,
  );
  await db.operationalState.update({
    where: { key: outboxKey },
    data: {
      updatedAt: new Date(0),
      payload: { ...(deferred.payload as object), notBefore: new Date(0).toISOString() },
    },
  });
  await drainImportEvents(
    databaseOf(db),
    async (outgoing) => {
      sent.push(outgoing);
    },
    1,
  );
  await drainImportEvents(databaseOf(db), async (outgoing) => {
    sent.push(outgoing);
  });
  assert.deepEqual(
    sent.filter((outgoing) => outgoing.eventId === event.eventId),
    [event, event],
  );
  assert.equal(
    await db.operationalState.count({ where: { key: "import-dispatch-" + event.eventId } }),
    1,
  );
  const approved = await approveDateIntervalReview(databaseOf(db), command);
  assert(approved.status === "approved" && approved.publicationId);
  assert("decisionSource" in approved && approved.decisionSource === "dateEvent");
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: approved.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(publication.fields, ["startDate", "endDate"]);
  assert.equal(publication.playlistRefresh, null);
  assert.equal(publication.notificationOutbox.length, 1);
  assert.deepEqual(await f.state(), staged.state);
  await dropCaptureBodies(db, staged.run.id);
  await changeRecipeActivation(databaseOf(db), {
    ...f.scope,
    expectedGeneration: event.generation,
    target: null,
    reason: "Exercise the exact date receipt after rollback",
  });
  const retained = await inspectDateIntervalReview(databaseOf(db), key, event);
  assert(retained.status === "approved" && "decisionSource" in retained);
  assert.equal(retained.decisionSource, "dateEvent");
  assert.equal(retained.auditId, approved.auditId);
  assert.equal(retained.publicationId, approved.publicationId);
  assert.deepEqual(await approveDateIntervalReview(databaseOf(db), command), approved);
  assert.deepEqual(
    await approveDateIntervalReview(databaseOf(db), { ...command, event: foreign }),
    {
      status: "blocked",
      reason: "eventMismatch",
    },
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 1);
});

test("Clawdbie can repair executable dates using selection, ordinary no-op or published correction", async (t) => {
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  for (const control of ["selection", "unchanged", "corrected"]) {
    const f = await fixture(t);
    const corrected = control === "corrected" ? await f.stage() : null;
    if (corrected)
      assert.equal(
        (await approveDateIntervalReview(databaseOf(db), corrected.command)).status,
        "approved",
      );
    const healthy = corrected ?? (control === "unchanged" ? await f.observe(f.html(dates)) : null);
    const before = await f.baseline();
    const interval = corrected ? changed : dates;
    const failedBody = f.html(interval).replace("<nav>", "<aside>").replace("</nav>", "</aside>");
    const failure = await f.observe(failedBody);
    assert.deepEqual(failure.result, { status: "failed", reason: "parser_error" });
    assert(failure.event?.profile === "program-repair");
    const prepared = await prepareRecipeImportEvent(databaseOf(db), failure.event);
    const event = programRepairEvent.parse(prepared.event);
    const inspect = {
      actorId: OPERATOR_ID,
      operation: "inspectProgramRepairEvent" as const,
      event,
    };
    if (corrected) {
      const approval = await inspectDateIntervalReview(databaseOf(db), corrected.key);
      assert(approval.status === "approved");
      const where = { id: f.source.id };
      const wrongTime = new Date(Date.parse(approval.completedAt) + 1).toISOString();
      const { lastSuccessAt, updatedAt } = failure.state;
      await db.festivalSource.update({
        where,
        data: { lastSuccessAt: new Date(wrongTime), updatedAt },
      });
      try {
        assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), inspect), {
          status: "blocked",
          reason: "healthyCaptureUnavailable",
        });
      } finally {
        await db.festivalSource.update({ where, data: { lastSuccessAt, updatedAt } });
      }
    }
    const inspected = await reviewProgramRepairEvent(databaseOf(db), inspect);
    assert(inspected.status === "ready", JSON.stringify(inspected));
    assert.equal(inspected.failed.text, failedBody);
    assert.equal(inspected.healthy.text, f.html(interval));
    if (corrected) {
      const completedAt = corrected.state.lastSuccessAt?.toISOString();
      const terminal = await inspectDateIntervalReview(databaseOf(db), corrected.key);
      assert(terminal.status === "approved" && completedAt);
      assert.equal(terminal.completedAt, completedAt);
      assert(terminal.reviewedAt >= completedAt);
      assert(completedAt >= corrected.plan.observation.observedAt);

      const nextDue = corrected.state.nextRunAt?.toISOString();
      assert(nextDue);
      const key = { id: corrected.run.id, actorId: f.scope.actorId };
      const retained = await databaseOf(db).transaction((tx) =>
        readProgramCaptureEvidence(tx, key, nextDue),
      );
      assert(retained.status === "verified", JSON.stringify(retained));
      assert.equal(retained.captures[0].body, f.html(changed));
      assert.equal(
        corrected.run.expiresAt.getTime() - Date.parse(retained.captures[0].observedAt),
        MAX_VERIFIED_PROGRAM_CAPTURE_RETENTION_MS,
      );
    }
    if (healthy) {
      const sealed = readSealedRecipeManifest(healthy.run.manifest, healthy.run.manifestSha256);
      assert(sealed);
      assert.equal(inspected.healthy.sha256, sealed.documents[0].sha256);
    }
    const source = f.recipe.source.replace(
      '["header", "nav"].map',
      '["header", doc.body.includes("<aside>") ? "aside" : "nav"].map',
    );
    assert.notEqual(source, f.recipe.source);
    const apply = {
      actorId: OPERATOR_ID,
      operation: "applyProgramRepairEvent" as const,
      event,
      caseId: inspected.caseId,
      source,
    };
    const receipt = await reviewProgramRepairEvent(databaseOf(db), apply);
    assert(receipt.status === "applied", JSON.stringify(receipt));
    assert.equal(receipt.generation, 2);
    assert.equal(receipt.programSha256, sha256Text(source));
    assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), receipt);
    const selected = await f.state();
    assert.deepEqual(
      { ...selected, legacyReviewAfter: failure.state.legacyReviewAfter },
      failure.state,
    );
    assert.deepEqual(await f.baseline(), before);
    assert.equal(
      await db.catalogPublication.count({ where: { festivalSlug: f.slug } }),
      corrected ? 1 : 0,
    );
    const replay = await f.observe(failedBody);
    assert.deepEqual(replay.result, { status: "unchanged" });
    assert.equal(replay.event, null);
    assert.deepEqual(await f.baseline(), before);
    assert.equal(
      await db.catalogPublication.count({ where: { festivalSlug: f.slug } }),
      corrected ? 1 : 0,
    );
  }
});

test("retrying the same source scope preserves the active program; new scope still revokes it", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.observe(f.html(dates))).result, { status: "unchanged" });
  const retry = await f.approveScope();
  assert.equal(retry.id, f.authorityAuditId);
  assert.equal((await f.approveScope(["endDate", "startDate"])).id, retry.id);
  const auditCount = () =>
    db.adminAuditEntry.count({
      where: { resourceKey: f.source.id, action: recipeSourceAuthorityAction },
    });
  assert.equal(await auditCount(), 1);
  const readActive = () =>
    databaseOf(db).transaction((tx) => readActiveStoredRecipe(tx, f.source.id, "preview"));
  assert(await readActive());
  const duplicate = await f.observe(f.html(dates));
  assert.deepEqual(duplicate.result, { status: "unchanged" });

  const wider = await f.approveScope(["startDate", "endDate", "lineup"]);
  assert.notEqual(wider.id, retry.id);
  assert.equal(await auditCount(), 2);
  await assert.rejects(readActive(), /no matching approval/);
});

test("a completed date candidate loses authority after a new wider source scope is recorded", async (t) => {
  const f = await fixture(t);
  const before = await f.baseline();
  const staged = await f.stage();
  assert(staged.event?.profile === "dates");
  const event = dateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), staged.event)).event,
  );
  await f.approveScope(["startDate", "endDate", "lineup"]);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(await inspectDateIntervalReview(databaseOf(db), staged.key), {
    status: "blocked",
    reason: "dateSourceScopeIncomplete",
  });
  assert.deepEqual(await approveDateIntervalReview(databaseOf(db), staged.command), {
    status: "blocked",
    reason: "dateSourceScopeIncomplete",
  });
  assert.deepEqual(await f.baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
  assert.equal(await db.editionProvenance.count({ where: { editionId: f.edition.id } }), 0);
});

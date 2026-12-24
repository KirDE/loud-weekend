import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { openProgramRepairCase } from "../lib/ingestion/recipe-program/repair-case.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { prepareProgramRepair } from "../lib/ingestion/recipe-program/repair-proposal.ts";
import {
  RECIPE_PROGRAM_ENGINE,
  runnerForBinding,
  runRecipeProgram,
} from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import {
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import {
  readProgramCaptureEvidence,
  readApprovedProgramControl,
  RECIPE_WORKER_LABEL,
  replayStoredRecipeCaptures,
} from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { observeRecipeEarly } from "../lib/ingestion/recipes/early-observation.ts";
import {
  programCandidateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewProgramCandidateHold } from "../lib/ingestion/recipes/program-candidate-hold.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { readProgramSelectionProof } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding, recipeEntryFetchUrl } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  prepareRecipeCaptureSet,
  readSealedRecipeManifest,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  recipeSourceAuthorityKey,
  type RecipeSourceAuthorityReview,
} from "../lib/ingestion/recipes/source-authority.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { missingFactReason } from "./support/source-check.ts";
import {
  archiveFixtureBinding,
  archiveFixtureBodies,
  boundedArchiveFixtureRecipe,
  padArchiveFixtureMarker,
} from "./support/recipe-archive-watch.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const year = 2027;
const cadence = 86_400;
const sourceCommit = "a".repeat(40);
const quiet = "<main><h1>Review the previous edition</h1></main>";
const uncertain = "<main><h1>Details about the festival will follow</h1></main>";
const invalid = "<main><p>Unexpected brochure</p></main>";
const proposesFacts = "<main><p>Ordinary sale</p></main>";
const warning = "Manual review only: Further edition details need independent review";
const trigger = { sourceCommit, trigger: "SCHEDULE" } as const;

async function fixture(
  t: TestContext,
  manual = true,
  entryMaxBytes?: number,
  entryFetchPath?: string,
) {
  const slug = "native-archive-" + randomUUID();
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/";
  const physicalPath = entryFetchPath ?? (entryMaxBytes ? undefined : "/language/");
  const fetchUrl = origin + (physicalPath ?? "/");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  const { id: festivalId } = await db.festival.create({
    data: {
      slug,
      name: "Archive example",
      country: "France",
      countryCode: "FR",
      officialUrl: url,
      genres: [],
    },
  });
  const { id: editionId } = await db.festivalEdition.create({
    data: {
      festivalId,
      year,
      startDate: new Date("2027-07-07"),
      endDate: new Date("2027-07-10"),
      recordState: "CURRENT",
      ticketStatus: "AVAILABLE",
      status: "PARTIAL",
      completeness: "PARTIAL",
      sourceUpdatedAt: new Date("2026-01-01"),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId,
      editionId,
      festivalSlug: slug,
      editionYear: year,
      url,
      parserKey: manual ? "manual_review" : "json_ld_event",
      strategies: [manual ? "manual_review" : "json_ld_event"],
      refreshPolicy: "daily",
      cadenceSeconds: cadence,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  const scope = { sourceId: source.id, editionId, actorId: OPERATOR_ID };
  const state = () => db.festivalSource.findUniqueOrThrow({ where });
  const active = () => db.$transaction((tx) => readActiveStoredRecipe(tx, source.id, "preview"));
  const baseline = () => readRecipeCatalogueContext(db, editionId, 4);
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const acquisition: [CaptureAcquisition] = [
    {
      requestedUrl: fetchUrl,
      finalUrl: fetchUrl,
      redirects: [],
      contentType: "text/html",
      status: 200,
    },
  ];
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: slug,
    revision: 1,
    editionYear: year,
    origin,
    entryPath: "/",
    documentPaths: ["/"],
    ...(physicalPath && { entryFetchPath: physicalPath }),
    ...(entryMaxBytes && { entryMaxBytes }),
  });
  async function register(revision: number, entryFetchPathOverride?: string) {
    const draftBinding =
      entryFetchPathOverride === undefined
        ? binding
        : recipeBinding.parse({ ...binding, revision, entryFetchPath: entryFetchPathOverride });
    const physicalUrl = recipeEntryFetchUrl(draftBinding);
    const draftAcquisition: [CaptureAcquisition] = [
      { ...acquisition[0], requestedUrl: physicalUrl, finalUrl: physicalUrl },
    ];
    const recipe = {
      version: 2,
      recipeId: slug,
      revision,
      engine: RECIPE_PROGRAM_ENGINE,
      source: `
        // Fixture revision ${revision}.
        function parse({ documents: [doc] }) {
          if (doc.body.includes("Unexpected brochure")) throw new Error("Unrecognized page");
          return { candidate: {
            schemaVersion: 1, festivalSlug: ${JSON.stringify(slug)}, sourceUrl: doc.url,
            fetchedAt: doc.observedAt, evidence: [], observedEditionYears: [],
            warnings: doc.body.includes("Details about") ? [${JSON.stringify(warning)}] : [],
            ...(doc.body.includes("Ordinary sale") ? { ticketStatus: "sold_out" } : {})
          } };
        }
      `,
    } as const;
    const registered = await registerRecipeDraft(
      db,
      { ...scope, draftRevision: revision },
      draftBinding,
      recipe,
    );
    assert("auditId" in registered);
    const draft = validateStoredRecipeDraft(draftBinding, recipe, revision);
    assert.equal(draft.kind, "program");
    const key = recipeSourceAuthorityKey(source, revision, draft);
    const review: RecipeSourceAuthorityReview = {
      version: 1,
      sourceSha256: key.sourceSha256,
      pairSha256: key.pairSha256,
      legacyCommitSha: sourceCommit,
      inventoryEvidenceSha256: "b".repeat(64),
      transport: "directEntry",
      fields: [],
      effects: ["manualReview"],
    };
    const approve = (reviewValue = review) =>
      recordRecipeSourceAuthority(db, { ...scope, revision, review: reviewValue });
    const reviewCapture = async (body: string) => {
      const { id: authorityAuditId } = await approve();
      const observedAt = new Date(Date.now() - 3_000).toISOString();
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const captures: [Capture] = [{ url, format: "html", body, observedAt }];
      const sealed = prepareProgramCaptureSet(
        draftBinding,
        recipe,
        captures,
        expiresAt,
        draftAcquisition,
      );
      const result = await runnerForBinding(draftBinding)(
        recipe.source,
        programCaptureInput(draftBinding, captures),
      );
      assert.equal(result.status, "parsed");
      assert(result.status === "parsed");
      return {
        revision,
        captures,
        programEvidence: {
          version: 1 as const,
          profile: "candidate" as const,
          allowedFields: [],
          evidenceAuthority: { archiveOnly: true as const },
          authorityAuditId,
          registrationAuditId: registered.auditId,
          acquisition: draftAcquisition,
          expiresAt,
          programSha256: sealed.manifest.programSha256,
          manifestSha256: sealed.sha256,
          baselineSha256: jsonDigest(await baseline()),
          outputSha256: jsonDigest(result.value),
        },
      };
    };
    return {
      draft: { ...draft, editionId },
      revision,
      registrationAuditId: registered.auditId,
      review,
      approve,
      reviewCapture,
    };
  }
  const change = (
    expectedGeneration: number,
    target: Parameters<typeof changeRecipeActivation>[1]["target"],
  ) =>
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration,
      target,
      reason: "Exact archive parity",
    });
  async function claim() {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const result = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(result);
    return result;
  }
  async function observe(
    body: string,
    status = 200,
    lease?: Awaited<ReturnType<typeof claim>>,
    physicalUrl = fetchUrl,
  ) {
    lease ??= await claim();
    const result = await executeDueRecipe(db, lease, trigger, () => async (target, options) => {
      assert.equal(target, physicalUrl);
      assert.equal(options?.redirect, "manual");
      return Object.defineProperty(
        new Response(body, { status, headers: { "content-type": "text/html" } }),
        "url",
        { value: physicalUrl },
      );
    });
    const capture = await db.importerRecipeCaptureRun.findUnique({
      where: { pinId: lease.pin.attemptId },
      include: {
        stagedAttempt: { include: { candidate: { include: { evidence: true, diffs: true } } } },
      },
    });
    const manifest = capture && readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
    const event = await readRecipeImportEvent(db, lease.pin.attemptId);
    return { result, capture, manifest, event, pin: lease.pin, source: await state() };
  }
  return {
    scope,
    slug,
    where,
    source,
    url,
    fetchUrl,
    state,
    active,
    baseline,
    register,
    change,
    observe,
    claim,
    acquisition,
  };
}

test("early archive observation preserves the normal slot and replays its exact receipt", async (t) => {
  const f = await fixture(t);
  const draft = await f.register(1);
  await f.change(0, await draft.reviewCapture(quiet));
  const lastSuccessAt = new Date(Date.now() - 3_000);
  const nextRunAt = new Date(lastSuccessAt.getTime() + cadence * 1000);
  await db.festivalSource.update({
    where: f.where,
    data: { lastSuccessAt, lastAttemptAt: lastSuccessAt, nextRunAt },
  });
  const baseline = await f.baseline();
  const request = {
    operation: "observeEarly" as const,
    requestId: randomUUID(),
    sourceId: f.scope.sourceId,
    editionId: f.scope.editionId,
    revision: 1,
    generation: 1,
    reason: "Confirm an existing archive observation and preserve its ordinary slot",
  };
  let fetches = 0;
  const observe = (command: typeof request, body: string) =>
    observeRecipeEarly(db, command, OPERATOR_ID, () => async (url, options) => {
      assert.equal(url, f.fetchUrl);
      assert.equal(options?.redirect, "manual");
      fetches++;
      return new Response(body, { headers: { "content-type": "text/html" } });
    });
  await assert.rejects(observe({ ...request, generation: 2 }, quiet), /exact active organizer/u);
  await db.festivalSource.update({ where: f.where, data: { consecutiveFailures: 1 } });
  assert.deepEqual(await observe(request, quiet), { status: "blocked", reason: "sourceNotReady" });
  assert.equal(fetches, 0);
  await db.festivalSource.update({ where: f.where, data: { consecutiveFailures: 0 } });

  const unchanged = await observe(request, quiet);
  assert(unchanged.status === "unchanged");
  assert.equal(unchanged.originalNextRunAt, nextRunAt.toISOString());
  assert.equal(await readRecipeImportEvent(db, unchanged.attemptId), null);
  assert.deepEqual(await observe(request, uncertain), unchanged);
  assert.equal(fetches, 1);
  assert.deepEqual((await f.state()).nextRunAt, nextRunAt);

  const diagnosticRequest = { ...request, requestId: randomUUID() };
  const pending = await observe(diagnosticRequest, uncertain);
  assert(pending.status === "reviewPending" && pending.candidateId);
  const warning = await readRecipeImportEvent(db, pending.attemptId);
  assert(warning?.profile === "candidate");
  assert.equal(warning.decision, "warningHold");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(db, warning)).event,
  );
  const ready = await reviewProgramCandidateHold(db, {
    operation: "inspectProgramCandidateEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert(ready.status === "ready");
  const held = await reviewProgramCandidateHold(db, {
    operation: "holdProgramCandidateEvent",
    actorId: OPERATOR_ID,
    event,
    decisionSha256: ready.decisionSha256,
  });
  assert.equal(held.status, "held");
  assert.deepEqual(await observe(diagnosticRequest, quiet), pending);
  assert.equal(fetches, 2);
  assert.deepEqual((await f.state()).nextRunAt, nextRunAt);
  assert.deepEqual(await f.baseline(), baseline);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
});

test("archive-only scope requires exact manual authority and unchanged source identity", async (t) => {
  const ordinary = await fixture(t, false);
  const wrong = await ordinary.register(1);
  await assert.rejects(() => wrong.approve(), /exact direct current manual source/);
  const f = await fixture(t);
  const draft = await f.register(1);
  assert.throws(() => draft.approve({ ...draft.review, effects: ["manualReview", "publication"] }));
  const target = await draft.reviewCapture(quiet);
  const exact = target.programEvidence;
  await assert.rejects(
    () =>
      f.change(0, {
        ...target,
        programEvidence: { ...exact, evidenceAuthority: { editionText: "Unrelated" } },
      }),
    /Invalid executable recipe selection evidence/,
  );
  await assert.rejects(
    () =>
      f.change(0, {
        ...target,
        programEvidence: { ...exact, manifestSha256: "f".repeat(64) },
      }),
    /Invalid executable recipe selection manifest/,
  );
  await assert.rejects(
    () =>
      f.change(0, {
        ...target,
        programEvidence: {
          ...exact,
          acquisition: [
            {
              ...exact.acquisition[0],
              requestedUrl: f.url,
              finalUrl: f.url,
            },
          ],
        },
      }),
    /Invalid executable recipe selection transport/,
  );
  await assert.rejects(
    () =>
      f.change(0, {
        ...target,
        captures: [{ ...target.captures[0], url: f.url + "2026/" }],
      }),
    /Invalid executable recipe selection transport/,
  );
  const proposed = await draft.reviewCapture(proposesFacts);
  await assert.rejects(() => f.change(0, proposed), /programCandidateOutOfScope/);
  await assert.rejects(
    () =>
      f.change(0, {
        ...target,
        programEvidence: { ...exact, authorityAuditId: wrong.registrationAuditId },
      }),
    /registration or source did not match/,
  );
  const before = await f.state();
  await f.change(0, target);
  const approved = await db.$transaction((tx) =>
    readProgramSelectionProof(tx, f.source.id, draft.draft, 1),
  );
  assert(approved?.controlCapture);
  assert.deepEqual(approved.authority.allowedFields, []);
  assert.equal(approved.authority.editionYear, year);
  assert.equal(approved.authority.sourceUrl, f.url);
  assert.equal((await f.state()).nextRunAt?.getTime(), before.nextRunAt?.getTime());
  const replacement = await f.register(2);
  await f.change(1, await replacement.reviewCapture(quiet));
  assert.equal((await f.active())?.revision, 2);
  const stale = await f.claim();
  await f.change(2, await draft.reviewCapture(quiet));
  assert.equal((await f.active())?.revision, 1);
  let fetched = false;
  await assert.rejects(() =>
    executeDueRecipe(db, stale, trigger, () => async () => {
      fetched = true;
      throw new Error("A stale worker must be fenced before acquiring a capture");
    }),
  );
  assert.equal(fetched, false);
  assert.equal(
    await db.importerRecipeCaptureRun.count({ where: { pinId: stale.pin.attemptId } }),
    0,
  );
  await f.change(3, null);
  assert.equal(await f.active(), null);
});

test("quiet archive and ambiguous warning reuse native cadence, exact holds and fetch failure audit", async (t) => {
  const f = await fixture(t);
  const original = await f.baseline();
  await f.change(0, await (await f.register(1)).reviewCapture(quiet));
  const observed = await f.observe(quiet);
  assert.deepEqual(observed.result, { status: "unchanged" });
  assert.equal(observed.capture?.stagedAttempt?.status, "UNCHANGED");
  assert.equal(observed.event, null);
  assert(observed.manifest?.version === 3);
  assert.equal(observed.manifest?.documents[0].acquisition?.finalUrl, f.fetchUrl);
  assert.equal(observed.manifest?.documents[0].url, f.url);
  assert.equal(await missingFactReason(db, f.scope.editionId), "otherEditionRead");
  const firstWarning = await f.observe(uncertain);
  assert.deepEqual(firstWarning.result, { status: "reviewPending" });
  assert.equal(await missingFactReason(db, f.scope.editionId), "resultPending");
  const staged = firstWarning.capture?.stagedAttempt?.candidate;
  assert(staged);
  assert.deepEqual(staged.warnings, [warning]);
  assert.deepEqual(staged.diffs, []);
  assert.deepEqual(staged.evidence, []);
  assert.equal(staged.publishable, false);
  assert.equal(firstWarning.source.consecutiveFailures, 0);
  assert.equal(
    firstWarning.source.nextRunAt!.getTime() - firstWarning.source.lastSuccessAt!.getTime(),
    cadence * 1_000,
  );
  assert(firstWarning.event?.profile === "candidate");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(db, firstWarning.event)).event,
  );
  assert.equal(event.decision, "warningHold");
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: true, obsolete: false });
  const inspect = {
    actorId: OPERATOR_ID,
    event,
    operation: "inspectProgramCandidateEvent",
  } as const;
  const receipt = await reviewProgramCandidateHold(db, inspect);
  assert.equal(receipt.status, "ready");
  assert(receipt.status === "ready");
  const hold = {
    ...inspect,
    operation: "holdProgramCandidateEvent",
    decisionSha256: receipt.decisionSha256,
  } as const;
  assert.deepEqual(
    await reviewProgramCandidateHold(db, { ...hold, decisionSha256: "f".repeat(64) }),
    {
      status: "blocked",
      reason: "intentMismatch",
    },
  );
  const terminal = await reviewProgramCandidateHold(db, hold);
  assert.equal(terminal.status, "held");
  await db.importerRecipeCaptureBody.deleteMany({ where: { runId: event.captureId } });
  assert.deepEqual(await reviewProgramCandidateHold(db, hold), terminal);
  assert.equal((await f.observe(uncertain)).event, null);
  assert.deepEqual((await f.observe(quiet)).result, { status: "unchanged" });
  const reopened = await f.observe(uncertain);
  assert.equal(reopened.event?.profile, "candidate");
  const failure = await f.observe("Missing", 404);
  assert.deepEqual(failure.result, { status: "failed", reason: "fetch_error" });
  assert.equal(failure.capture, null);
  assert.equal(failure.source.consecutiveFailures, 1);
  assert.equal(failure.source.lastSuccessAt?.getTime(), reopened.source.lastSuccessAt?.getTime());
  const failureAudit = await db.adminAuditEntry.findMany({
    where: {
      action: "ingestion.recipe.archive-fetch-failed",
      metadata: { path: ["attemptPinId"], equals: failure.pin.attemptId },
    },
  });
  assert.equal(failureAudit.length, 1);
  assert.equal(
    (await db.ingestionAttempt.findUniqueOrThrow({ where: { id: failureAudit[0].target! } }))
      .httpStatus,
    404,
  );
  assert.deepEqual(await f.baseline(), original);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
  assert.equal(await db.editionProvenance.count({ where: { editionId: f.scope.editionId } }), 0);
});

test("initial and recurring archive warnings never become automatic repair controls", async (t) => {
  const f = await fixture(t);
  const registered = await f.register(1);
  await f.change(0, await registered.reviewCapture(uncertain));
  const proof = await db.$transaction((tx) =>
    readProgramSelectionProof(tx, f.source.id, registered.draft, 1),
  );
  assert(proof && "initialDiagnostic" in proof && proof.initialDiagnostic);
  assert.equal(proof.controlCapture, undefined);
  assert.equal((await f.active())?.revision, 1);
  assert.deepEqual((await f.observe(uncertain)).result, { status: "reviewPending" });
  async function repairCase() {
    const failed = await f.observe(invalid);
    assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
    assert(failed.event?.profile === "program-repair");
    return openProgramRepairCase(db, {
      actorId: OPERATOR_ID,
      sourceId: f.source.id,
      failureAuditId: failed.event.failureAuditId,
    });
  }
  assert.deepEqual(await repairCase(), { status: "blocked", reason: "healthyCaptureUnavailable" });
  const control = await f.observe(quiet);
  assert(control.capture);
  assert.deepEqual((await f.observe(uncertain)).result, { status: "reviewPending" });
  const afterQuiet = await repairCase();
  assert.equal(afterQuiet.status, "opened");
  assert(afterQuiet.status === "opened");
  assert.equal(afterQuiet.healthy.captureId, control.capture.id);
  const replacement = await f.register(2);
  assert.deepEqual(
    await prepareProgramRepair(db, {
      caseId: afterQuiet.caseId,
      sourceId: f.source.id,
      actorId: OPERATOR_ID,
      revision: replacement.revision,
      registrationAuditId: replacement.registrationAuditId,
    }),
    { status: "blocked", reason: "replacementUnproven" },
  );
  assert.equal((await f.active())?.revision, 1);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
  await registered.approve({
    ...registered.review,
    fields: ["lineup"],
    effects: ["publication", "provider", "otherNotifications"],
  });
  assert.deepEqual(
    await openProgramRepairCase(db, {
      actorId: OPERATOR_ID,
      sourceId: f.source.id,
      failureAuditId: afterQuiet.failureAuditId,
    }),
    { status: "blocked", reason: "selectionChanged" },
  );
});

for (const limit of [undefined, 1_048_576, 2_097_152, 10_485_760]) {
  test(`native archive persists the exact ${limit ?? "ordinary"} page and rejects unrelated slots`, async (t) => {
    const f = await fixture(t, true, limit, "/en");
    t.after(() =>
      db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: f.source.id } } }),
    );
    const page = quiet.padEnd(10_485_760);
    const registered = await f.register(1);
    const original = quiet.padEnd(limit ?? 1_048_576);
    await f.change(0, await registered.reviewCapture(original));
    const { capture, manifest, result } = await f.observe(page);
    assert.deepEqual(result, { status: "unchanged" });
    assert(capture && manifest?.version === 3);
    assert.equal(manifest.documents[0].maxBytes, limit);
    assert.equal(manifest.documents[0].sha256, sha256Text(page));
    for (const body of [Buffer.from(page), Buffer.from("extra")])
      await assert.rejects(
        db.importerRecipeCaptureBody.create({ data: { runId: capture.id, position: 2, body } }),
      );
    assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: capture.id } }), 2);
    const oversized = await f.observe(page + "!");
    assert.equal(oversized.capture, null);
    assert.equal(oversized.result.status, "failed");
  });
}

test("large archive repair exposes the approved entry limit but still requires reviewed selection", async (t) => {
  const f = await fixture(t, true, 1_048_576, "/en");
  const registered = await f.register(1);
  const healthy = quiet.padEnd(628_131);
  const failed = invalid.padEnd(1_048_577);
  await f.change(0, await registered.reviewCapture(healthy));
  const failure = await f.observe(failed);
  assert(failure.event?.profile === "program-repair");
  const event = programRepairEvent.parse((await prepareRecipeImportEvent(db, failure.event)).event);
  const command = { actorId: OPERATOR_ID, event };
  const inspection = await reviewProgramRepairEvent(db, {
    ...command,
    operation: "inspectProgramRepairEvent",
  });
  assert(inspection.status === "ready");
  assert.equal(inspection.entryMaxBytes, 1_048_576);
  assert.deepEqual(inspection.healthy, { text: healthy, sha256: sha256Text(healthy) });
  assert.deepEqual(inspection.failed, { text: failed, sha256: sha256Text(failed) });
  const result = await reviewProgramRepairEvent(db, {
    ...command,
    operation: "applyProgramRepairEvent",
    caseId: inspection.caseId,
    source: inspection.program.text.replace("Unexpected brochure", "Unknown layout"),
  });
  assert.deepEqual(result, { status: "blocked", reason: "replacementUnproven" });
  assert.equal((await f.active())?.revision, 1);
  assert.deepEqual(await f.state(), failure.source);
});

test("a larger archive switches to the exact direct route and rolls back between working recipes", async (t) => {
  const f = await fixture(t, true, 1024 * 1024, "/en");
  const initial = await f.baseline();
  const binding = archiveFixtureBinding(new URL(f.url).origin);
  const recipe = boundedArchiveFixtureRecipe;
  const routed = { ...binding, revision: 2, entryFetchPath: "/en" };
  const large = padArchiveFixtureMarker(
    await readFile(archiveFixtureBodies("home"), "utf8"),
    600 * 1024,
  );
  assert(Buffer.byteLength(large) > 512 * 1024);
  await registerRecipeDraft(db, f.scope, binding, recipe);
  function declarative(
    body: string,
    revision = 1,
    targetBinding = binding,
    acquisition = f.acquisition.map((item) => ({ ...item, requestedUrl: f.url, finalUrl: f.url })),
  ) {
    const observedAt = new Date(Date.now() - 3_000).toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const captures: [Capture] = [{ url: f.url, format: "html", body, observedAt }];
    const seal = prepareRecipeCaptureSet(targetBinding, recipe, captures, expiresAt, acquisition);
    assert(seal.manifest.version === 2 && seal.manifest.archiveWatch);
    return {
      revision,
      captures,
      archiveEvidence: {
        version: 1 as const,
        acquisition,
        manifestSha256: seal.sha256,
        expiresAt,
        expectedOutcome: seal.manifest.archiveWatch,
      },
    };
  }
  const prior = declarative(large);
  assert.equal(prior.archiveEvidence.expectedOutcome.outcome, "archive");
  await f.change(0, prior);
  const oldObservation = await f.observe(large, 200, undefined, f.url);
  assert.deepEqual(oldObservation.result, { status: "unchanged" });
  assert(oldObservation.capture);
  const program = await f.register(3);
  const working = (bytes: string) => declarative(bytes, 2, routed, f.acquisition);
  await registerRecipeDraft(db, { ...f.scope, draftRevision: 2 }, routed, recipe);
  const rootRedirect = await f.claim();
  let requests = 0;
  assert.deepEqual(
    await executeDueRecipe(db, rootRedirect, trigger, () => async (target, options) => {
      assert.equal(target, f.url);
      assert.equal(options?.redirect, "manual");
      requests++;
      return new Response(null, { status: 307, headers: { location: f.fetchUrl } });
    }),
    { status: "failed", reason: "fetch_error" },
  );
  assert.equal(requests, 1);
  const futureProgram = await program.reviewCapture(large);
  await assert.rejects(() => f.change(1, futureProgram), /preserve the current source authority/);
  const fallback = working(large);
  const routedSeal = prepareRecipeCaptureSet(
    routed,
    recipe,
    fallback.captures,
    fallback.archiveEvidence.expiresAt,
    f.acquisition,
  );
  assert(routedSeal.manifest.version === 2);
  const routeAltered = structuredClone(routedSeal.manifest);
  routeAltered.documents[0].acquisition = {
    ...routeAltered.documents[0].acquisition,
    requestedUrl: f.url + "different/",
    finalUrl: f.url + "different/",
  };
  assert.deepEqual(
    replaySealedRecipe(
      routed,
      recipe,
      sha256Text(JSON.stringify(routeAltered)),
      routeAltered,
      fallback.captures,
      new Date().toISOString(),
    ),
    { status: "invalid" },
  );
  await assert.rejects(
    () =>
      f.change(1, {
        ...fallback,
        archiveEvidence: {
          ...fallback.archiveEvidence,
          acquisition: prior.archiveEvidence.acquisition,
        },
      }),
    /Invalid archive selection capture authority/,
  );
  await f.change(1, fallback);
  const workingObservation = await f.observe(large);
  assert.deepEqual(workingObservation.result, { status: "unchanged" });
  assert.equal(workingObservation.capture?.stagedAttempt?.requestedUrl, f.url);
  assert.equal(workingObservation.capture?.stagedAttempt?.finalUrl, f.fetchUrl);
  const currentMarker = large.replace("</body>", "<h2>Official 2027 announcement</h2></body>");
  assert.equal(working(currentMarker).archiveEvidence.expectedOutcome.outcome, "review");
  const expanded = large + " ".repeat(1_048_577 - Buffer.byteLength(large));
  const contradictory = await program.reviewCapture(
    expanded + "<h2>Official 2027 announcement</h2>",
  );
  await assert.rejects(
    () => f.change(2, contradictory),
    /Executable recipe changed the reviewed archive outcome/,
  );
  await f.change(2, await program.reviewCapture(expanded));
  const approval = await db.$transaction((tx) =>
    readProgramSelectionProof(tx, f.source.id, program.draft, 3),
  );
  assert(approval && "archivePredecessor" in approval && approval.archivePredecessor);
  assert.deepEqual(approval.archivePredecessor, {
    revision: 2,
    pairSha256: routedSeal.manifest.pairSha256,
  });
  const control = approval.controlCapture;
  assert(control);
  const approved = await db.$transaction((tx) =>
    readApprovedProgramControl(
      tx,
      {
        ...control,
        sourceId: f.source.id,
        draft: program.draft,
      },
      new Date().toISOString(),
    ),
  );
  assert.equal(approved?.document.sha256, sha256Text(expanded));

  const lease = await f.claim();
  const observedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const captures: [Capture] = [{ url: f.url, format: "html", body: large, observedAt }];
  const result = await runRecipeProgram(
    program.draft.recipe.source,
    programCaptureInput(program.draft.binding, captures),
  );
  assert.equal(result.status, "parsed");
  const payload = JSON.stringify(result);
  const sealed = prepareProgramCaptureSet(
    program.draft.binding,
    program.draft.recipe,
    captures,
    expiresAt,
    f.acquisition,
    { payload, outcome: { status: "candidate", diagnostic: false } },
  );
  const original = sealed.manifest.documents[0];
  const recordedAt = new Date();
  const bodyBytes = Buffer.from(large, "utf8");
  const foreign = f.url + "different/";
  const rejected = [
    { manifestSha256: "f".repeat(64) },
    { body: Buffer.from(large + " ", "utf8") },
    { body: Buffer.from("tiny foreign entry", "utf8") },
    { position: 2 },
    { documents: [original, original] },
    { documents: [{ ...original, maxBytes: undefined }] },
    { documents: [{ ...original, maxBytes: 2_097_152 }] },
    { documents: [{ ...original, acquisition: { ...original.acquisition, finalUrl: foreign } }] },
    { documents: [{ ...original, url: foreign }] },
    { pairSha256: "f".repeat(64) },
    { programSha256: "f".repeat(64) },
    { payload: payload + " " },
  ];
  for (const tampered of rejected) {
    const { manifestSha256, body, payload: output, position, ...manifestFields } = tampered;
    const manifest = JSON.parse(JSON.stringify({ ...sealed.manifest, ...manifestFields }));
    await assert.rejects(
      () =>
        db.$transaction(async (tx) => {
          await tx.importerRecipeCaptureRun.create({
            data: {
              sourceId: f.source.id,
              revision: 3,
              pinId: lease.pin.attemptId,
              recordedBy: RECIPE_WORKER_LABEL,
              recordedAt,
              expiresAt: new Date(expiresAt),
              manifest,
              manifestSha256: manifestSha256 ?? sha256Text(JSON.stringify(manifest)),
              bodies: {
                create: [
                  { position: position ?? 0, body: body ?? bodyBytes },
                  { position: 1, body: Buffer.from(output ?? payload, "utf8") },
                ],
              },
            },
          });
          await tx.$executeRaw`SET CONSTRAINTS "ImporterRecipeCaptureBody_archive_program_bound" IMMEDIATE`;
        }),
      /Oversized (executable )?recipe capture requires its exact sealed/,
    );
    assert.equal(
      await db.importerRecipeCaptureRun.count({ where: { pinId: lease.pin.attemptId } }),
      0,
    );
  }
  const observed = await f.observe(large, 200, lease);
  assert.deepEqual(observed.result, { status: "unchanged" });
  assert(observed.capture && observed.manifest?.version === 3);
  assert.equal(observed.manifest.documents[0].sha256, sha256Text(large));
  assert.equal(observed.event, null);
  for (const [runId, position] of [
    [control.id, 1],
    [control.id, 2],
    [control.id, 3],
    [observed.capture.id, 2],
    [observed.capture.id, 3],
  ] as const) {
    await assert.rejects(
      () =>
        db.$transaction(async (tx) => {
          await tx.importerRecipeCaptureBody.create({
            data: { runId, position, body: Buffer.from("tiny foreign payload") },
          });
          await tx.$executeRaw`SET CONSTRAINTS "ImporterRecipeCaptureBody_archive_program_bound" IMMEDIATE`;
        }),
      /Oversized executable recipe capture requires its exact sealed approved archive entry/,
    );
  }
  assert.equal(
    observed.source.nextRunAt!.getTime() - observed.source.lastSuccessAt!.getTime(),
    cadence * 1_000,
  );
  const incompatible = await f.register(4, "/another-direct-page");
  const proposed = await incompatible.reviewCapture(large);
  const activeBefore = await f.active();
  await assert.rejects(
    () => f.change(3, proposed),
    /Archive replacement must retain the approved declarative route/,
  );
  assert.deepEqual(await f.active(), activeBefore);
  assert.deepEqual(await f.state(), observed.source);
  assert.equal(
    await db.importerRecipeCaptureRun.count({ where: { sourceId: f.source.id, revision: 4 } }),
    0,
  );
  await assert.rejects(
    () => f.change(3, declarative(large)),
    /Archive rollback requires its approved declarative revision/,
  );
  const compatible = await f.register(5);
  await f.change(3, await compatible.reviewCapture(large));
  const renewed = await db.$transaction((tx) =>
    readProgramSelectionProof(tx, f.source.id, compatible.draft, 4),
  );
  assert(renewed && "archivePredecessor" in renewed);
  assert.deepEqual(renewed.archivePredecessor, approval.archivePredecessor);
  assert.deepEqual((await f.observe(large)).result, { status: "unchanged" });
  await f.change(4, working(large));
  assert.equal((await f.active())?.revision, 2);
  assert.deepEqual((await f.observe(large)).result, { status: "unchanged" });
  const historical = await replayStoredRecipeCaptures(
    db,
    { id: oldObservation.capture.id, actorId: OPERATOR_ID },
    new Date().toISOString(),
  );
  assert.equal(historical.status, "replayed");
  const executableHistory = await db.$transaction((tx) =>
    readProgramCaptureEvidence(
      tx,
      { id: observed.capture!.id, actorId: OPERATOR_ID },
      new Date().toISOString(),
    ),
  );
  assert.equal(executableHistory.status, "verified");
  assert.deepEqual(await f.baseline(), initial);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
});

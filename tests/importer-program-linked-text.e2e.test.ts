import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import {
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import { readProgramCaptureEvidence } from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { collectionFailureAction, executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  programCandidateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import {
  approveProgramCandidateReview,
  inspectProgramCandidateReview,
} from "../lib/ingestion/recipes/program-candidate-review.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { type ProgramSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const year = 2027;
const city = "Example City";
const nextCity = "Other City";
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const cadenceSeconds = 86_400;
const path = "/assets/module-ver.js";
const shell = '<head><script type="module" src="' + path + '"></script></head>';
const statement = (location: string) => "07.-10. July 2027 | " + location + " Country";
const asset = (location = city, version = "old") =>
  "function OfficialHeader(){return r.jsx('p',{className:'banner',children:" +
  JSON.stringify(statement(location)) +
  "});} /* parser-variant:" +
  version +
  " */";

function sourceProgram(slug: string, acceptsRepair = false) {
  return String.raw`
    function parse(input) {
      const [entry, child] = input.documents;
      if (!/parser-variant:(old${acceptsRepair ? "|new" : ""})/.test(child.body))
        throw new Error("Unrecognized record variant");
      const candidate = {
        schemaVersion:1, festivalSlug:${JSON.stringify(slug)}, sourceUrl:entry.url,
        fetchedAt:child.observedAt, warnings:[], observedEditionYears:[], evidence:[],
      };
      const matched = /(\d{2})\.-(\d{2})\. July 2027 \| (.+?) Country/.exec(child.body);
      if (!matched) {
        candidate.warnings.push("The official module has no current interval");
        return {candidate};
      }
      const [witness, first, last, city] = matched;
      const fields = { startDate: "2027-07-" + first, endDate: "2027-07-" + last, city };
      return {candidate:{
        ...candidate, ...fields, observedEditionYears:[2027],
        evidence:Object.keys(fields).map(field=>({field,sourceUrl:entry.url,observedAt:child.observedAt}))
      },sourceProof:{document:child.stepId,statement:witness}};
    }
  `;
}

async function setup(t: TestContext, entryPath = "/") {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "native-linked-" + randomUUID().replaceAll("-", "");
  const origin = "https://" + slug + ".example.test";
  const url = origin + entryPath;
  const childUrl = origin + path;
  const admin = await db.user.create({ data: { email: slug + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Example Festival",
      city,
      country: "Germany",
      countryCode: "DE",
      officialUrl: url,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      ticketStatus: "AVAILABLE",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      sourceUpdatedAt: new Date("2026-01-01"),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear: year,
      url,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      followLinkPattern: "^/assets/module-[a-z]+\\.js$",
      refreshPolicy: "daily",
      cadenceSeconds,
      nextRunAt: new Date(Date.now() + 60_000),
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "linked-text",
    revision: 1,
    editionYear: year,
    origin,
    entryPath,
    documentPaths: [entryPath, path],
    linkedText: { documentPath: path, selector: "head > script" },
  });
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: sourceProgram(slug),
  };
  const draft = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
  assert("auditId" in draft);
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    validateStoredRecipeDraft(binding, recipe, 1),
  );
  const recordAuthority = (transport: "directEntry" | "composedDocuments") =>
    recordRecipeSourceAuthority(databaseOf(db), {
      ...scope,
      revision: 1,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        transport,
        legacyCommitSha: "1".repeat(40),
        inventoryEvidenceSha256: "2".repeat(64),
        fields: ["startDate", "endDate", "city"],
        effects: ["publication", "dateMovedNotification", "manualReview"],
      },
    });
  const get = (target: string, contentType: string): CaptureAcquisition => ({
    requestedUrl: target,
    finalUrl: target,
    redirects: [],
    status: 200,
    contentType,
  });
  const acquisition: [CaptureAcquisition, CaptureAcquisition] = [
    get(url, "text/html"),
    get(childUrl, "text/javascript"),
  ];
  const captures: Capture[] = [
    { url, format: "html", body: shell, observedAt: new Date(Date.now() - 3_000).toISOString() },
    {
      url: childUrl,
      format: "text",
      body: asset(),
      observedAt: new Date(Date.now() - 2_000).toISOString(),
    },
  ];
  const baseline = () => readRecipeCatalogueContext(databaseOf(db), edition.id, 5);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const output = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert(output.status === "parsed", JSON.stringify(output));
  const programEvidence: ProgramSelectionEvidence = {
    version: 1,
    profile: "candidate",
    registrationAuditId: draft.auditId,
    authorityAuditId: (await recordAuthority("directEntry")).id,
    allowedFields: ["startDate", "endDate", "city"],
    evidenceAuthority: {
      linkedText: {
        component: "OfficialHeader",
        tag: "p",
        className: "banner",
        template: "{range} {year} | {city} Country",
      },
    },
    acquisition,
    expiresAt,
    programSha256: sealed.manifest.programSha256,
    manifestSha256: sealed.sha256,
    baselineSha256: jsonDigest(await baseline()),
    outputSha256: jsonDigest(output.value),
  };
  const select = () =>
    changeRecipeActivation(databaseOf(db), {
      ...scope,
      expectedGeneration: 0,
      reason: "Verify the bound example module under the existing source",
      target: { revision: 1, captures, programEvidence },
    });
  await assert.rejects(select, /Executable recipe registration or source did not match/);
  programEvidence.authorityAuditId = (await recordAuthority("composedDocuments")).id;
  await select();
  const active = await readActiveStoredRecipe(databaseOf(db), source.id, "preview");
  assert(active);
  assert.equal(active.generation, 1);
  assert.deepEqual(active.binding.linkedText, binding.linkedText);
  const afterSelection = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(afterSelection.followLinkPattern, source.followLinkPattern);
  assert.deepEqual(afterSelection.nextRunAt, source.nextRunAt);

  async function run(body = asset(), status = 200) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim?.pin.program);
    assert.equal(claim.catalogueContext?.version, 5);
    const requested: string[] = [];
    const result = await executeDueRecipe(
      databaseOf(db),
      claim,
      { sourceCommit: "a".repeat(40), trigger: "SCHEDULE" },
      () => async (target, options) => {
        assert.equal(options.redirect, "manual");
        requested.push(target);
        return new Response(target === url ? shell : body, {
          status: target === url ? 200 : status,
          headers: { "content-type": target === url ? "text/html" : "text/javascript" },
        });
      },
    );
    assert.deepEqual(requested, [url, childUrl]);
    const captured = await db.importerRecipeCaptureRun.findUnique({
      where: { pinId: claim.pin.attemptId, recordedBy: "runtime:recipe-importer" },
      include: { stagedAttempt: { include: { candidate: { include: { evidence: true } } } } },
    });
    return { result, captured, claim, after: await db.festivalSource.findUniqueOrThrow({ where }) };
  }
  return { source, scope, binding, recipe, run, baseline, childUrl, slug, programEvidence };
}

test("the ordinary composed attempt verifies child provenance and keeps city corrections protected", async (t) => {
  const f = await setup(t);
  const before = await f.baseline();
  const healthy = await f.run();
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const manifest = readSealedRecipeManifest(
    healthy.captured?.manifest,
    healthy.captured?.manifestSha256 ?? "",
  );
  assert(manifest?.version === 3);
  assert.deepEqual(
    manifest.documents.map(({ format }) => format),
    ["html", "text"],
  );
  const evidence = healthy.captured?.stagedAttempt?.candidate?.evidence;
  assert.equal(evidence?.length, 3);
  assert(
    evidence?.every(
      (entry) => entry.sourceUrl === f.childUrl && entry.contentHash === sha256Text(asset()),
    ),
  );
  assert.equal(healthy.after.consecutiveFailures, 0);
  assert.equal(healthy.after.cadenceSeconds, cadenceSeconds);
  assert.deepEqual(await f.baseline(), before);
  const unavailable = await f.run("gone", 404);
  assert.deepEqual(unavailable.result, { status: "failed", reason: "fetch_error" });
  assert.equal(unavailable.captured, null);
  assert.equal(unavailable.after.consecutiveFailures, 1);
  assert.deepEqual(unavailable.after.lastSuccessAt, healthy.after.lastSuccessAt);
  assert.equal(
    unavailable.after.nextRunAt!.getTime() - unavailable.after.lastAttemptAt!.getTime(),
    3_600_000,
  );
  const changed = await f.run(asset(nextCity));
  assert.deepEqual(changed.result, { status: "reviewPending" });
  assert.deepEqual(await f.baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.slug } }), 0);
  await changeRecipeActivation(databaseOf(db), {
    ...f.scope,
    expectedGeneration: 1,
    reason: "Restore the registered example legacy route",
    target: null,
  });
  const state = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.equal(state.followLinkPattern, f.source.followLinkPattern);
});

test("a lost page keeps its typed cause and is reported once per lasting failure", async (t) => {
  const f = await setup(t);
  const notices = [];
  for (const attempt of [1, 2, 3, 4]) {
    const { result, claim, after } = await f.run("gone", 404);
    assert.deepEqual(result, { status: "failed", reason: "fetch_error" });
    assert.equal(after.consecutiveFailures, attempt);
    const { attemptId } = claim.pin;
    const audit = await db.adminAuditEntry.findFirstOrThrow({
      where: { action: collectionFailureAction, resourceKey: f.source.id },
      orderBy: { createdAt: "desc" },
    });
    assert.deepEqual(audit.metadata, {
      attemptPinId: attemptId,
      generation: 1,
      revision: 1,
      outcome: "fetch_error",
      failures: [{ stepId: "document-1", reason: "http", status: 404 }],
    });
    const queued = await readRecipeImportEvent(databaseOf(db), attemptId);
    if (attempt < 3) {
      assert.equal(queued, null);
      continue;
    }
    assert(queued);
    const { event } = await prepareRecipeImportEvent(databaseOf(db), queued);
    assert(event?.kind === "recipe" && validDispatchEvent(event));
    assert.equal(event.notice, "fetch_error");
    assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
      ready: true,
      obsolete: false,
    });
    notices.push(event);
  }
  assert.equal(notices[0].eventId, notices[1].eventId);
  assert.deepEqual((await f.run()).result, { status: "unchanged" });
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), notices[1]), {
    ready: false,
    obsolete: true,
  });
});

test("code-only repair receives and replays both sealed linked documents under the original cadence", async (t) => {
  const f = await setup(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const healthy = await f.run();
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const diagnosticAsset = asset().replace(statement(city), "No published dates");
  const diagnostic = await f.run(diagnosticAsset);
  assert.deepEqual(diagnostic.result, { status: "failed", reason: "parser_error" });
  assert.deepEqual(diagnostic.after.lastSuccessAt, healthy.after.lastSuccessAt);
  assert.equal(diagnostic.after.consecutiveFailures, 1);
  assert.equal(
    diagnostic.after.nextRunAt!.getTime() - diagnostic.after.lastAttemptAt!.getTime(),
    3_600_000,
  );
  assert(diagnostic.captured);
  const stored = await readProgramCaptureEvidence(
    databaseOf(db),
    {
      actorId: f.scope.actorId,
      id: diagnostic.captured.id,
    },
    new Date().toISOString(),
  );
  assert(stored.status === "verified" && stored.programResult.status === "parsed");
  assert.deepEqual(stored.programOutcome, {
    status: "failed",
    reason: "programCandidateEvidenceUnproven",
  });
  assert.deepEqual((stored.programResult.value.candidate as { warnings: string[] }).warnings, [
    "The official module has no current interval",
  ]);
  const diagnosticNotice = await readRecipeImportEvent(
    databaseOf(db),
    diagnostic.claim.pin.attemptId,
  );
  assert(diagnosticNotice?.profile === "program-repair");
  const diagnosticEvent = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), diagnosticNotice)).event,
  );
  const diagnosticCase = await reviewProgramRepairEvent(databaseOf(db), {
    actorId: OPERATOR_ID,
    event: diagnosticEvent,
    operation: "inspectProgramRepairEvent",
  });
  assert(diagnosticCase.status === "ready", JSON.stringify(diagnosticCase));
  assert.equal(diagnosticCase.healthy.linkedText?.sha256, sha256Text(asset()));
  assert.equal(diagnosticCase.failed.linkedText?.sha256, sha256Text(diagnosticAsset));

  const failed = await f.run(asset(city, "new"));
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  const queued = await readRecipeImportEvent(databaseOf(db), failed.claim.pin.attemptId);
  assert(queued?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  const request = { actorId: OPERATOR_ID, event };
  const ready = await reviewProgramRepairEvent(databaseOf(db), {
    ...request,
    operation: "inspectProgramRepairEvent",
  });
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.healthy.linkedText?.sha256, sha256Text(asset()));
  assert.equal(ready.failed.linkedText?.sha256, sha256Text(asset(city, "new")));
  const replaced = await reviewProgramRepairEvent(databaseOf(db), {
    ...request,
    operation: "applyProgramRepairEvent",
    caseId: ready.caseId,
    source: sourceProgram(f.slug, true),
  });
  assert(replaced.status === "applied", JSON.stringify(replaced));
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.deepEqual(source.nextRunAt, failed.after.nextRunAt);
  assert.equal(source.followLinkPattern, f.source.followLinkPattern);
  assert.deepEqual((await f.run(asset(city, "new"))).result, { status: "unchanged" });
});

async function publishChangedDate(t: TestContext, entryPath?: string) {
  const f = await setup(t, entryPath);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const updated = await f.run(asset().replace("07.-10.", "08.-11."));
  assert.deepEqual(updated.result, { status: "reviewPending" });
  const captured = updated.captured;
  const candidate = captured?.stagedAttempt?.candidate;
  assert(captured && candidate);
  const queued = await readRecipeImportEvent(databaseOf(db), updated.claim.pin.attemptId);
  assert(queued?.profile === "candidate");
  assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: captured.id } }), 3);
  const prepared = await prepareRecipeImportEvent(databaseOf(db), queued);
  assert(prepared.event, "Linked date correction did not produce an operator event");
  const event = programCandidateReviewEvent.parse(prepared.event);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  assert.equal(event.candidateId, candidate.id);
  const key = {
    actorId: OPERATOR_ID,
    candidateId: candidate.id,
    captureId: captured.id,
    manifestSha256: captured.manifestSha256,
  };
  const reviewed = await inspectProgramCandidateReview(databaseOf(db), key, event);
  assert(reviewed.status === "ready", JSON.stringify(reviewed));
  assert.deepEqual(reviewed.before, { startDate, endDate });
  assert.deepEqual(reviewed.after, { startDate: "2027-07-08", endDate: "2027-07-11" });
  assert.deepEqual(
    reviewed.changes.map(({ field }) => field),
    ["startDate", "endDate"],
  );
  assert(reviewed.evidence.every(({ sourceUrl }) => sourceUrl === f.childUrl));
  const command = {
    actorId: key.actorId,
    candidateId: key.candidateId,
    intent: reviewed.intent,
    confirmDateCorrection: true,
    event,
  };
  assert.deepEqual(
    await approveProgramCandidateReview(databaseOf(db), {
      ...command,
      confirmDateCorrection: false,
    }),
    {
      status: "blocked",
      reason: "dateCorrectionConfirmationRequired",
    },
  );
  const applied = await approveProgramCandidateReview(databaseOf(db), command);
  assert(applied.status === "approved" && applied.publicationId, JSON.stringify(applied));
  assert.equal(applied.decisionSource, "candidateEvent");
  assert.deepEqual(await approveProgramCandidateReview(databaseOf(db), command), applied);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  const newBaseline = await f.baseline();
  assert(newBaseline.version === 5);
  assert.equal(newBaseline.startDate, "2027-07-08");
  assert.equal(newBaseline.endDate, "2027-07-11");
  assert.equal(newBaseline.city, city);
  const where = { editionId: f.scope.editionId };
  const notes = await db.editionProvenance.findMany({
    where,
    orderBy: { field: "asc" },
    select: { field: true, url: true, note: true, checkedAt: true },
  });
  return { f, where, notes, observedAt: new Date(reviewed.evidence[0].observedAt) };
}

test("a protected changed date publishes once and links its registered page, not the module", async (t) => {
  const { f, where, notes, observedAt } = await publishChangedDate(t);
  const note = { url: f.source.url, note: "", checkedAt: observedAt };
  assert.deepEqual(notes, [
    { field: "endDate", ...note },
    { field: "startDate", ...note },
  ]);

  const { captured } = await f.run(asset().replace("07.-10.", "09.-12."));
  const candidate = captured?.stagedAttempt?.candidate;
  assert(captured && candidate);
  const inspect = () =>
    inspectProgramCandidateReview(databaseOf(db), {
      actorId: OPERATOR_ID,
      candidateId: candidate.id,
      captureId: captured.id,
      manifestSha256: captured.manifestSha256,
    });
  assert.equal((await inspect()).status, "ready");
  // The same note refuses an observation that is older than its own.
  const checkedAt = new Date(Date.now() + 60_000);
  await db.editionProvenance.updateMany({ where, data: { checkedAt } });
  assert.deepEqual(await inspect(), { status: "blocked", reason: "dateFreshnessStale" });
});

test("a protected changed date is published without a note when no page is readable", async (t) => {
  const { notes } = await publishChangedDate(t, "/program.json");
  assert.deepEqual(notes, []);
});

test("an independently approved child route revision may update its compiled presentation locator", async (t) => {
  const f = await setup(t);
  const documentPath = "/assets/module-next.js";
  const childUrl = f.binding.origin + documentPath;
  const binding = recipeBinding.parse({
    ...f.binding,
    revision: 2,
    documentPaths: ["/", documentPath],
    linkedText: { documentPath, selector: "head > script" },
  });
  const recipe = { ...f.recipe, revision: 2 };
  const draft = await registerRecipeDraft(databaseOf(db), f.scope, binding, recipe);
  assert("auditId" in draft);
  const captures: Capture[] = [
    {
      url: f.source.url,
      format: "html",
      body: shell.replace(path, documentPath),
      observedAt: new Date(Date.now() - 3_000).toISOString(),
    },
    {
      url: childUrl,
      format: "text",
      body: asset().replace("OfficialHeader", "RevisedHeader"),
      observedAt: new Date(Date.now() - 2_000).toISOString(),
    },
  ];
  const acquisition: [CaptureAcquisition, CaptureAcquisition] = [
    { ...f.programEvidence.acquisition[0] },
    {
      requestedUrl: childUrl,
      finalUrl: childUrl,
      redirects: [],
      status: 200,
      contentType: "text/javascript",
    },
  ];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const output = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert(output.status === "parsed");
  const programEvidence: ProgramSelectionEvidence = {
    ...f.programEvidence,
    registrationAuditId: draft.auditId,
    acquisition,
    expiresAt,
    manifestSha256: sealed.sha256,
    outputSha256: jsonDigest(output.value),
    evidenceAuthority: {
      linkedText: {
        component: "RevisedHeader",
        tag: "p",
        className: "banner",
        template: "{range} {year} | {city} Country",
      },
    },
  };
  const command = {
    ...f.scope,
    expectedGeneration: 1,
    reason: "Approve the changed official linked route",
    target: { revision: 2, captures, programEvidence },
  };
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), command),
    /Executable recipe registration or source did not match/,
  );
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(
    f.source,
    2,
    validateStoredRecipeDraft(binding, recipe, 2),
  );
  programEvidence.authorityAuditId = (
    await recordRecipeSourceAuthority(databaseOf(db), {
      ...f.scope,
      revision: 2,
      review: {
        version: 1,
        sourceSha256,
        pairSha256,
        transport: "composedDocuments",
        legacyCommitSha: "1".repeat(40),
        inventoryEvidenceSha256: "2".repeat(64),
        fields: ["startDate", "endDate", "city"],
        effects: ["publication", "dateMovedNotification", "manualReview"],
      },
    })
  ).id;
  await changeRecipeActivation(databaseOf(db), command);
  const active = await readActiveStoredRecipe(databaseOf(db), f.source.id, "preview");
  assert(active);
  assert.equal(active.generation, 2);
  assert.deepEqual(active.binding.linkedText, binding.linkedText);
  const unchanged = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.deepEqual(unchanged.nextRunAt, f.source.nextRunAt);
  assert.equal(unchanged.followLinkPattern, f.source.followLinkPattern);
});

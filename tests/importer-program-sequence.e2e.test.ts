import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import {
  HEAVY_PURCHASE,
  HEAVY_STOCK,
  heavyProvider,
  heavyStockResponse,
} from "./support/heavy-stock-fixture.ts";
import { inventoryMediaType } from "../lib/ingestion/recipes/inventory-document.ts";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { addSeparateArtist } from "../lib/catalog/new-artist.ts";
import { db } from "./support/db.ts";
import { verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease, releaseOwnedSourceLease } from "../lib/ingestion/lease.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { runStoredRecipeVerification } from "../lib/ingestion/recipe-program/stored-verification.ts";
// Exercise the installed JavaScript relay with the protected repair inspection.
import { relayLineupRequest } from "../scripts/lineup-review-relay.mjs";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  RecipeSelectionConflictError,
} from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { readProgramCaptureEvidence } from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  recordRecipeSourceAuthority,
  registerRecipeDraft,
  previewRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  recheckRecipeSource,
  scheduleFirstCheck,
} from "../lib/ingestion/recipes/early-observation.ts";
import {
  programCandidateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewProgramCandidateHold } from "../lib/ingestion/recipes/program-candidate-hold.ts";
import {
  programCaptureInput,
  proveProgramHtmlChainCaptures,
} from "../lib/ingestion/recipes/program-captures.ts";
import { compareRecipeDrafts } from "../lib/ingestion/recipes/program-comparison.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { inspectProgramShadow } from "../lib/ingestion/recipes/shadow.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { registerRecipeSource } from "../lib/ingestion/recipes/source-move.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { withRefusedInserts } from "./support/refused-inserts.ts";
import { assertFirstCheck, firstCheckCommand } from "./support/first-check.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const warning = "Check the revised programme";
const startDate = "2027-06-04";
const endDate = "2027-06-05";
const revised = "2027-06-06";
const noticeUrl = "https://partner.example.test/reports?id=17";

function sequence(slug: string, origin: string) {
  const binding = recipeBinding.parse({
    version: 1,
    revision: 1,
    bindingId: "page-sequence",
    programCpuMs: 1500,
    editionYear: 2027,
    origin,
    entryPath: "/",
    entryFetchPath: "/en/",
    documentPaths: ["/"],
    pageSequence: {
      maxPages: 6,
      routes: [
        { path: "/list/", format: "html" },
        { prefix: "/posts/", selector: "a" },
        { url: noticeUrl, format: "html" },
      ],
      discovery: `function parse({documents}) {
        if (documents.length === 1) return {next:[{path:"/list/",parent:0}]};
        if (documents.length !== 2) return {next:[]};
        const $ = cheerio.load(documents[1].body);
        const next=$("a").toArray().map(node=>({path:$(node).attr("href"),parent:1}));
        return {next:[...next,{url:${JSON.stringify(noticeUrl)},parent:0}]};
      }`,
    },
  });
  const recipe = {
    version: 2,
    revision: 1,
    recipeId: binding.bindingId,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse({documents}) {
      const [entry,,report,,,notice] = documents;
      const read = doc => doc.body.match(/<time>([^<]+)<\\/time>/)[1];
      return {candidate:{
        schemaVersion:1, festivalSlug:${JSON.stringify(slug)}, sourceUrl:entry.url, fetchedAt:entry.observedAt,
        startDate:read(entry), endDate:read(report), observedEditionYears:[Number(read(entry).slice(0,4))],
        warnings:notice.body.includes("Provisional")?[${JSON.stringify(warning)}]:[],
        evidence:[entry,report].map((doc,index)=>({
          field:index?"endDate":"startDate",sourceUrl:doc.url,observedAt:doc.observedAt,
        })),
      }};
    }`,
    verification: `function parse({editionYear,documents}) {
      if(documents.length!==6 || documents.some(doc=>!doc.body.includes("Edition "+editionYear)))
        return {status:"withheld"};
      const claims=[["startDate",0],["endDate",2]].map(([field,i])=>{
        const doc=documents[i], value=cheerio.load(doc.body)("main time").text();
        return {field,role:doc.stepId,value,excerpt:value};
      });
      return {
        status:"confirmed",editionYear,requiredFields:["startDate","endDate"],claims,
        documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
        warnings:cheerio.load(documents[5].body)("strong").text()==="Provisional"?[${JSON.stringify(warning)}]:[],
      };
    }`,
  };
  return { binding, recipe };
}

async function sourceFixture(t: TestContext) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "sequence-" + randomUUID().replaceAll("-", "");
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/";
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Example Festival",
      country: "Germany",
      countryCode: "DE",
      officialUrl: url,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(),
    },
  });
  const actorId = OPERATOR_ID;
  await db.user.upsert({
    where: { id: actorId },
    create: { id: actorId, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  const registered = await registerRecipeSource(
    databaseOf(db),
    {
      operation: "registerSource",
      festivalSlug: slug,
      editionId: edition.id,
      url,
      refreshPolicy: "daily",
      reason: "Read the official page",
    },
    actorId,
  );
  const where = { id: registered.sourceId };
  const source = await db.festivalSource.findUniqueOrThrow({ where });
  t.after(async () => {
    await db.festivalSource.update({ where, data: { enabled: false } });
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId };
  const baseline = () => readRecipeCatalogueContext(databaseOf(db), edition.id, 4);
  return { slug, origin, url, source, edition, actorId, scope, baseline, where };
}

async function reviewCompleteProgram(
  { scope, source, edition }: Awaited<ReturnType<typeof sourceFixture>>,
  { binding, recipe }: ReturnType<typeof sequence>,
  documentRoles: Record<string, string>,
  effects: string[],
  reviewOnly: boolean | "lineupChanges" = false,
  optional = ["status"],
) {
  const fields = Object.keys(documentRoles);
  const { revision } = recipe;
  const stored = await registerRecipeDraft(
    databaseOf(db),
    { ...scope, draftRevision: revision },
    binding,
    recipe,
  );
  assert("auditId" in stored);
  const draft = validateStoredRecipeDraft(binding, recipe, revision);
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    revision,
    draft,
  );
  const approved = await recordRecipeSourceAuthority(databaseOf(db), {
    ...scope,
    revision,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      verificationSha256,
      legacyCommitSha: "1".repeat(40),
      inventoryEvidenceSha256: "2".repeat(64),
      transport: binding.pageSequence ? "composedDocuments" : "directEntry",
      fields: fields
        .filter((f) => f !== "ticketsUrl")
        .map((f) => (f === "ticketStatus" ? "ordinaryAdmission" : f)),
      effects,
    },
  });
  const approval = {
    profile: "candidate",
    authorityAuditId: approved.id,
    allowedFields: fields,
    evidenceAuthority: {
      storedVerification: {
        sha256: verificationSha256,
        documentRoles,
        ...(reviewOnly && {
          [reviewOnly === true ? "reviewOnly" : "reviewLineupChanges"]: true,
        }),
        completeCandidate: {
          requiredFields: binding.pageSequence
            ? fields.filter((field) =>
                reviewOnly
                  ? !optional.includes(field)
                  : field !== "ticketsUrl" && field !== "ticketStatus",
              )
            : ["startDate", "endDate"],
          ...(binding.pageSequence && { pageSequence: true }),
        },
      },
    },
  };
  const pins = {
    sourceId: source.id,
    editionId: edition.id,
    revision,
    sourceSha256,
    pairSha256,
    programSha256: draft.programSha256,
    registrationAuditId: stored.auditId,
    selection: { generation: 0, revision: null },
  };
  async function seal(
    shadow: Pick<
      Extract<Awaited<ReturnType<typeof inspectProgramShadow>>, { status: "captured" }>,
      "captures" | "acquisition" | "preview"
    >,
    before: Awaited<ReturnType<typeof readRecipeCatalogueContext>>,
  ) {
    const { captures, acquisition, preview } = shadow;
    assert("status" in preview && preview.status === "parsed");
    const proof = binding.pageSequence
      ? await proveProgramHtmlChainCaptures(binding, captures)
      : undefined;
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const sealed = prepareProgramCaptureSet(
      binding,
      recipe,
      captures,
      expiresAt,
      acquisition,
      undefined,
      proof,
    );
    const programEvidence = programSelectionEvidence.parse({
      ...approval,
      version: 1,
      registrationAuditId: pins.registrationAuditId,
      programSha256: pins.programSha256,
      acquisition,
      expiresAt,
      manifestSha256: sealed.sha256,
      baselineSha256: jsonDigest(before),
      outputSha256: jsonDigest(preview.value),
    });
    return { revision, captures, programEvidence };
  }
  async function targetFor(
    selection: { revision: number | null; generation: number },
    request: NonNullable<Parameters<typeof inspectProgramShadow>[3]>,
  ) {
    const before = await readRecipeCatalogueContext(databaseOf(db), edition.id, 4);
    const shadow = await inspectProgramShadow(
      databaseOf(db),
      scope.actorId,
      { ...pins, selection, scope: approval },
      request,
    );
    assert(
      shadow.status === "captured",
      JSON.stringify(shadow.status === "unavailable" && shadow.failures),
    );
    return seal(shadow, before);
  }
  return { pins, approval, seal, targetFor };
}

test("six ordered pages bind selection, scheduled dates, signed hold and parser repair", async (t) => {
  const fixture = await sourceFixture(t);
  const { slug, origin, source, actorId, scope, baseline, where } = fixture;
  const before = await baseline();
  const { binding, recipe } = sequence(slug, origin);
  const { pins, approval, seal } = await reviewCompleteProgram(
    fixture,
    { binding, recipe },
    { startDate: "entry", endDate: "page-2" },
    ["publication", "dateMovedNotification", "manualReview"],
  );
  const posts = ["dates", "guest", "travel"].map((name) => "/posts/" + name + "/");
  const urls = [...["/en/", "/list/", ...posts].map((path) => origin + path), noticeUrl];
  const links = posts.map((path) => '<a href="' + path + '">Article</a>').join("");
  function bodies(change: boolean) {
    return [
      "<time>" + startDate + "</time>",
      links,
      "<time>" + (change ? revised : endDate) + "</time>",
      // Together more than 3 MiB, so the pages share one large slot.
      "Guest".padEnd(change ? 1_600_000 : 5),
      "Travel".padEnd(change ? 1_600_000 : 6),
      change ? "<strong>Provisional</strong>" : "Confirmed",
    ].map((text) => "<main><h1>Edition 2027</h1>" + text + "</main>");
  }
  const seen: string[] = [];
  const request =
    (change = false) =>
    async (target: string) => {
      seen.push(target);
      const index = urls.indexOf(target);
      assert(index >= 0);
      return new Response(bodies(change)[index], { headers: { "content-type": "text/html" } });
    };
  await assert.rejects(
    inspectProgramShadow(
      databaseOf(db),
      actorId,
      { ...pins, scope: { ...approval, authorityAuditId: "stale" } },
      () => request(),
    ),
    /approval/,
  );
  assert.deepEqual(seen, []);
  const shadow = await inspectProgramShadow(
    databaseOf(db),
    actorId,
    { ...pins, scope: approval },
    () => request(),
  );
  assert(
    shadow.status === "captured",
    JSON.stringify(shadow.status === "unavailable" && shadow.failures),
  );
  assert.deepEqual(seen.splice(0), urls);
  const { captures, acquisition, preview } = shadow;
  assert.equal(captures[0].url, source.url);
  assert.equal(acquisition[0].requestedUrl, urls[0]);
  assert.equal(acquisition[0].finalUrl, urls[0]);
  assert("status" in preview && preview.status === "parsed");
  assert.equal(preview.verification?.status, "parsed");
  const target = await seal(shadow, before);
  const select = {
    ...scope,
    expectedGeneration: 0,
    reason: "Verify an ordered page sequence",
    target,
  };
  const substituted = captures.map((doc, i) =>
    i === 4 ? { ...doc, body: doc.body.replace("Travel", "Parking") } : doc,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      ...select,
      target: { ...target, captures: substituted },
    }),
    /manifest/i,
  );
  assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
  await changeRecipeActivation(databaseOf(db), select);
  const activation = await findRecipeActivationReceipt(databaseOf(db), select);
  assert.equal(activation?.generation, 1);
  const reordered = captures.slice();
  [reordered[2], reordered[3]] = [reordered[3], reordered[2]];
  assert.equal(
    await findRecipeActivationReceipt(databaseOf(db), {
      ...select,
      target: { ...target, captures: reordered },
    }),
    null,
  );
  await assert.rejects(
    findRecipeActivationReceipt(databaseOf(db), {
      ...select,
      target: { ...target, revision: 2147483648 },
    }),
    /revision/i,
  );
  assert(await readActiveStoredRecipe(databaseOf(db), source.id, "preview"));
  assert.deepEqual(
    (await db.festivalSource.findUniqueOrThrow({ where })).nextRunAt,
    source.nextRunAt,
  );

  async function observe(change = false) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    const result = await executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => request(change),
    );
    assert.deepEqual(seen.splice(0), urls);
    assert.deepEqual(result, { status: change ? "reviewPending" : "unchanged" });
    const attemptId = lease.pin.attemptId;
    const run = await db.importerRecipeCaptureRun.findFirstOrThrow({
      where: { pinId: attemptId },
      include: {
        bodies: true,
        stagedAttempt: { include: { candidate: { include: { diffs: true, evidence: true } } } },
      },
    });
    assert.equal(run.stagedAttempt?.status, change ? "REVIEW" : "UNCHANGED");
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    assert(manifest?.version === 3);
    assert.deepEqual(
      manifest.documents.map((doc) => doc.acquisition.requestedUrl),
      urls,
    );
    assert.equal(manifest.documents[0].url, source.url);
    assert.deepEqual(
      manifest.documents.map((doc) => doc.sha256),
      bodies(change).map(sha256Text),
    );
    assert.deepEqual(run.bodies.map((row) => row.position).sort(), [0, 3]);
    return {
      run,
      event: await readRecipeImportEvent(databaseOf(db), attemptId),
      documents: manifest.documents,
    };
  }
  const quiet = await observe();
  assert.equal(quiet.event, null);
  const { run, event: queued, documents } = await observe(true);
  assert(queued?.profile === "candidate");
  assert.equal(queued.decision, "completeCandidateHold");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  const candidate = run.stagedAttempt?.candidate;
  assert(candidate);
  assert.equal(event.candidateId, candidate.id);
  assert.equal(event.captureId, run.id);
  assert.equal(event.manifestSha256, run.manifestSha256);
  assert.deepEqual(
    candidate.diffs.map((d) => [d.field, d.beforeValue, d.afterValue]),
    [["endDate", endDate, revised]],
  );
  for (const [field, index] of [
    ["startDate", 0],
    ["endDate", 2],
  ] as const) {
    assert.deepEqual(
      candidate.evidence
        .filter((row) => row.field === field)
        .map((row) => [row.sourceUrl, row.contentHash, row.observedAt.toISOString()]),
      [[urls[index], documents[index].sha256, documents[index].observedAt]],
    );
  }
  const replay = await readProgramCaptureEvidence(
    databaseOf(db),
    { id: run.id, actorId },
    new Date().toISOString(),
  );
  assert(replay.status === "verified" && replay.chainProof);
  assert.deepEqual(
    replay.captures.map((doc) => doc.body),
    bodies(true),
  );
  const inspect = { operation: "inspectProgramCandidateEvent" as const, actorId, event };
  const ready = await reviewProgramCandidateHold(databaseOf(db), inspect);
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.changeCount, 1);
  assert.deepEqual(ready.warnings, [warning]);
  const hold = {
    operation: "holdProgramCandidateEvent" as const,
    actorId,
    event,
    decisionSha256: ready.decisionSha256,
  };
  assert.equal(
    (await reviewProgramCandidateHold(databaseOf(db), { ...hold, decisionSha256: "f".repeat(64) }))
      .reason,
    "intentMismatch",
  );
  const held = await reviewProgramCandidateHold(databaseOf(db), hold);
  assert.equal(held.status, "held");
  assert.equal(held.reason, "unresolvedCandidate");
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(await reviewProgramCandidateHold(databaseOf(db), hold), held);
  assert.deepEqual(await baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);

  // A plain sentence on the final page must not become a warning for the current edition.
  await observe();
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  const lease = await claimRecipeSourceLease(databaseOf(db), {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(lease);
  const changed = bodies(false);
  changed[5] = changed[5].replace("Confirmed", "Provisional guidance for visitors");
  await executeDueRecipe(
    databaseOf(db),
    lease,
    { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
    () => async (target) =>
      new Response(changed[urls.indexOf(target)], { headers: { "content-type": "text/html" } }),
  );
  const failure = await readRecipeImportEvent(databaseOf(db), lease.pin.attemptId);
  assert(failure?.profile === "program-repair");
  const repair = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), failure)).event,
  );
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), repair), {
    ready: true,
    obsolete: false,
  });
  const requestRepair = { operation: "inspectProgramRepairEvent" as const, event: repair };
  const inspected = await reviewProgramRepairEvent(databaseOf(db), { ...requestRepair, actorId });
  assert(inspected.status === "readyDocuments", inspected.status);
  const reply = relayLineupRequest(requestRepair, () => ({
    status: 0,
    stdout: JSON.stringify(inspected),
  }));
  assert.deepEqual(reply.pageSequence.routes, binding.pageSequence?.routes);
  assert.equal(reply.pageSequence.discovery, undefined);
  assert.equal(reply.healthy.extraDocuments.length, 5);
  assert.equal(reply.healthy.extraDocuments[4].text, bodies(false)[5]);
  assert.equal(reply.healthy.extraDocuments[4].url, noticeUrl);
  assert.equal(reply.failed.extraDocuments[4].text, changed[5]);
  assert.equal(reply.failed.extraDocuments[4].role, "page-5");
  const fix = {
    operation: "applyProgramRepairEvent" as const,
    actorId,
    event: repair,
    caseId: reply.caseId,
    source: recipe.source.replace(
      'includes("Provisional")',
      'includes("<strong>Provisional</strong>")',
    ),
  };
  const wrong = await reviewProgramRepairEvent(databaseOf(db), {
    ...fix,
    source: recipe.source.replace('includes("Provisional")', 'includes("Confirmed")'),
  });
  assert(wrong.status === "blocked" && wrong.reason === "healthyOutputChanged");
  const applied = await reviewProgramRepairEvent(databaseOf(db), fix);
  assert(applied.status === "applied", JSON.stringify(applied));
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), fix), applied);
  const active = await readActiveStoredRecipe(databaseOf(db), source.id, "preview");
  assert(active);
  assert.deepEqual(active.binding, binding);
  assert.equal(active.recipe.verification, recipe.verification);
  assert.equal(active.recipe.source, fix.source);
  await observe();
  assert.deepEqual(await baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
});

test("a renamed module script keeps its reviewed dates and city on the ordinary schedule", async (t) => {
  const f = await sourceFixture(t);
  const city = "Example City";
  await db.festival.update({ where: { id: f.source.festivalId! }, data: { city } });
  const followLinkPattern = "^/assets/index-[a-z0-9]+\\.js$";
  Object.assign(
    f.source,
    await db.festivalSource.update({ where: f.where, data: { followLinkPattern } }),
  );
  const read = `const text=/className:"date",children:"([^"]+)"/.exec(documents[1].body)?.[1] ?? "";
    const found=/^(\\d{2})-(\\d{2}) June (2027) in (.+)$/.exec(text);`;
  const { binding, recipe } = sequence(f.slug, f.origin);
  const { entryFetchPath: _entry, ...direct } = binding;
  const pair = {
    binding: recipeBinding.parse({
      ...direct,
      pageSequence: {
        maxPages: 2,
        routes: [{ prefix: "/assets/", selector: "head > script", format: "text" }],
        discovery: `function parse({documents:[entry,script]}) {
          return {next:script?[]:[{path:cheerio.load(entry.body)("head > script").attr("src"),parent:0}]};
        }`,
      },
    }),
    recipe: {
      ...recipe,
      source: `function parse({documents}) {
        ${read}
        const [entry,script]=documents;
        const candidate={schemaVersion:1,festivalSlug:${JSON.stringify(f.slug)},sourceUrl:entry.url,
          fetchedAt:entry.observedAt,warnings:[],observedEditionYears:[],evidence:[]};
        if(!found) return {candidate};
        const fields={startDate:"2027-06-"+found[1],endDate:"2027-06-"+found[2],city:found[4]};
        return {candidate:{...candidate,...fields,observedEditionYears:[2027],
          evidence:Object.keys(fields).map(field=>({
            field,sourceUrl:script.url,observedAt:script.observedAt,
          }))}};
      }`,
      verification: `function parse({editionYear,documents}) {
        ${read}
        if(!found) return {status:"withheld"};
        const values={startDate:"2027-06-"+found[1],endDate:"2027-06-"+found[2],city:found[4]};
        return {
          status:"confirmed",editionYear,requiredFields:Object.keys(values),warnings:[],
          claims:Object.entries(values).map(([field,value])=>({field,role:"page-1",value,excerpt:text})),
          documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
        };
      }`,
    },
  };
  const review = await reviewCompleteProgram(
    f,
    pair,
    { startDate: "page-1", endDate: "page-1", city: "page-1" },
    ["publication", "dateMovedNotification", "manualReview"],
  );
  // Larger than the ordinary body bound, so the database verifies the stored script as well.
  const padding = "x".repeat(1_600_000);
  const respond =
    (name: string, days = "04-05") =>
    () =>
    async (url: string) =>
      new Response(
        url === f.url
          ? `<html><head><script type="module" src="/assets/${name}.js"></script></head></html>`
          : `x("p",{className:"date",children:"${days} June 2027 in ${city}"});//${padding}`,
        { headers: { "content-type": url === f.url ? "text/html" : "text/javascript" } },
      );
  const before = await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5);
  const shadow = await inspectProgramShadow(
    databaseOf(db),
    f.actorId,
    { ...review.pins, scope: review.approval },
    respond("index-a1"),
  );
  assert(shadow.status === "captured", JSON.stringify(shadow));
  const target = await review.seal(shadow, before);
  await changeRecipeActivation(databaseOf(db), {
    ...f.scope,
    expectedGeneration: 0,
    reason: "Select the reviewed module script reader",
    target,
  });
  async function run(name: string, days?: string) {
    await db.festivalSource.update({ where: f.where, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      ...f.scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim?.pin.program);
    return executeDueRecipe(
      databaseOf(db),
      claim,
      { sourceCommit: "a".repeat(40), trigger: "SCHEDULE" },
      respond(name, days),
    );
  }
  assert.deepEqual(await run("index-a1"), { status: "unchanged" });
  assert.deepEqual(await run("index-b2"), { status: "unchanged" });
  const unreadable = await run("index-c3", "Soon");
  assert.deepEqual(unreadable, { status: "failed", reason: "parser_error" });
  assert.deepEqual(await readRecipeCatalogueContext(databaseOf(db), f.edition.id, 5), before);
});

test("an inventory document past the third page binds the worker and the canonical readback", async (t) => {
  const { slug, origin, url, source, edition, scope, baseline, where } = await sourceFixture(t);
  const fields = ["startDate", "endDate", "ticketStatus", "ticketsUrl"];
  const purchaseUrl = HEAVY_PURCHASE;
  const stock = HEAVY_STOCK;
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "inventory",
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath: "/",
    documentPaths: ["/"],
    pageSequence: {
      maxPages: 4,
      routes: [
        { path: "/a", format: "html" },
        { path: "/b", format: "html" },
        { url: stock, format: "json", inventory: { source: heavyProvider, purchaseUrl } },
      ],
      discovery: `function parse({documents:d}){
        if(d.length===1)return {next:[{parent:0,path:"/a"},{parent:0,path:"/b"}]};
        if(d.length===3)return {next:[{parent:0,url:${JSON.stringify(stock)}}]};
        return {next:[]};
      }`,
    },
  });
  const recipe = {
    version: 2,
    recipeId: "inventory",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse({documents:d,editionYear}){
      const entry=d[0],stock=d[3],data=JSON.parse(stock.body).data;
      const [startDate,endDate]=cheerio.load(entry.body)("time").text().split(" ");
      const ticketStatus=data.html.includes('option value="1"')?"available":"unknown";
      return {candidate:{
        schemaVersion:1,festivalSlug:${JSON.stringify(slug)},sourceUrl:entry.url,fetchedAt:entry.observedAt,
        startDate,endDate,ticketStatus,ticketsUrl:${JSON.stringify(purchaseUrl)},
        warnings:[],observedEditionYears:[editionYear],
        ticketSupplement:{sourceUrl:entry.url,ticketUrl:stock.url,editionYear},
        evidence:["startDate","endDate","ticketsUrl","ticketStatus","ticketsUrl"].map((field,i)=>{
          const doc=i<3?entry:stock; return {field,sourceUrl:doc.url,observedAt:doc.observedAt};
        }),
      }};
    }`,
    verification: `function parse({documents,editionYear}){
      const entry=documents[0],stock=documents[3],data=JSON.parse(stock.body).data;
      const startDate=data.meta.startDate.slice(0,10),endDate="${endDate}";
      if(!entry.body.includes(startDate+" "+endDate)||data.meta.status!=="published"||
        !cheerio.load(data.html)('select option[value="1"]').length)return {status:"withheld"};
      const fields=${JSON.stringify(fields)};
      const link=cheerio.load(entry.body)("a").attr("href");
      if(link!==${JSON.stringify(purchaseUrl)})return {status:"withheld"};
      const values=[startDate,endDate,link,"available",${JSON.stringify(purchaseUrl)}];
      return {status:"confirmed",editionYear,editionInterval:{startDate,endDate},requiredFields:fields,
        documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
        claims:[...fields.slice(0,2),"ticketsUrl",...fields.slice(2)].map((field,i)=>({
          field,role:i<3?"entry":"page-3",value:values[i],excerpt:values[i]})),
        warnings:[],ordinaryAdmission:true};
    }`,
  };
  const draft = validateStoredRecipeDraft(binding, recipe);
  const registered = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
  assert("auditId" in registered);
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    draft,
  );
  const reviewed = await recordRecipeSourceAuthority(databaseOf(db), {
    ...scope,
    revision: 1,
    review: {
      version: 1,
      sourceSha256,
      pairSha256,
      verificationSha256,
      legacyCommitSha: "1".repeat(40),
      inventoryEvidenceSha256: "2".repeat(64),
      transport: "composedDocuments",
      fields: ["startDate", "endDate", "ordinaryAdmission"],
      effects: ["publication", "dateMovedNotification", "manualReview", "otherNotifications"],
    },
  });
  const approval = {
    profile: "candidate",
    authorityAuditId: reviewed.id,
    allowedFields: fields,
    evidenceAuthority: {
      storedVerification: {
        sha256: verificationSha256,
        documentRoles: {
          startDate: "entry",
          endDate: "entry",
          ticketsUrl: "entry-and-pages",
          ticketStatus: "pages",
        },
        completeCandidate: { requiredFields: fields, pageSequence: true },
      },
    },
  };
  const request = Object.assign(
    () => async (target: string) => {
      assert([url, origin + "/a", origin + "/b"].includes(target));
      const html = `<time>${startDate} ${endDate}</time><a href="${purchaseUrl}">Tickets</a>`;
      return new Response(html, {
        headers: { "content-type": "text/html" },
      });
    },
    {
      inventory: async (url: string) =>
        heavyStockResponse(url) ?? assert.fail("Unexpected inventory route"),
    },
  );
  const pins = {
    sourceId: source.id,
    editionId: edition.id,
    revision: 1,
    registrationAuditId: registered.auditId,
    sourceSha256,
    pairSha256,
    programSha256: draft.programSha256,
    selection: { revision: null, generation: 0 },
    scope: approval,
  };
  const setOfficial = (host: string) =>
    db.festival.update({
      where: { id: edition.festivalId },
      data: { officialUrl: "https://" + host },
    });
  await setOfficial("ample.test");
  await assert.rejects(
    inspectProgramShadow(databaseOf(db), scope.actorId, pins, request),
    /unavailable/,
  );
  await setOfficial("www.example.test");
  await assert.rejects(
    inspectProgramShadow(databaseOf(db), scope.actorId, { ...pins, scope: undefined }, request),
    /direct program/,
  );
  const shadow = await inspectProgramShadow(databaseOf(db), scope.actorId, pins, request);
  assert(
    shadow.status === "captured",
    JSON.stringify(shadow.status === "unavailable" && shadow.failures),
  );
  const { captures, acquisition, preview } = shadow;
  assert("status" in preview && preview.status === "parsed");
  assert.equal(acquisition[3].contentType, inventoryMediaType);
  assert.doesNotMatch(captures[3].body, /synthetic|csrf|cookie|<input|<form|widget_data/i);
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const expiresAt = new Date(Date.now() + 120000).toISOString();
  const sealed = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiresAt,
    acquisition,
    undefined,
    proof,
  );
  const programEvidence = programSelectionEvidence.parse({
    ...approval,
    version: 1,
    registrationAuditId: registered.auditId,
    programSha256: draft.programSha256,
    acquisition,
    expiresAt,
    manifestSha256: sealed.sha256,
    baselineSha256: jsonDigest(await baseline()),
    outputSha256: jsonDigest(preview.value),
  });
  const select = {
    ...scope,
    expectedGeneration: 0,
    reason: "Verify a public inventory replay",
    target: { revision: 1, captures, programEvidence },
  };
  const other = acquisition.map((a, i) =>
    i === 3 ? { ...a, contentType: "application/json" } : a,
  );
  assert.throws(() =>
    prepareProgramCaptureSet(binding, recipe, captures, expiresAt, other, undefined, proof),
  );
  await changeRecipeActivation(databaseOf(db), select);
  const run = async () => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120000,
    });
    assert(lease);
    return executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      request,
    );
  };
  const result = await run();
  assert(result.status === "published", JSON.stringify(result));
  const changed = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.equal(changed.ticketStatus, "AVAILABLE");
  assert.equal(changed.ticketsUrl, purchaseUrl);
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: result.publicationId },
    include: { playlistRefresh: true },
  });
  assert.equal(publication.playlistRefresh, null);
  assert.deepEqual(publication.fields.toSorted(), ["ticketStatus", "ticketsUrl"]);
  assert.deepEqual(await run(), { status: "unchanged" });
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
});

async function activateRoster(t: TestContext) {
  const fixture = await sourceFixture(t);
  const { scope, slug, origin, baseline, edition } = fixture;
  const artist = await db.artist.create({
    data: {
      slug: "artist-" + randomUUID(),
      name: "Original " + slug,
      identityState: "LINKED",
      aliases: [],
      genres: [],
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  await db.lineupEntry.create({
    data: { editionId: edition.id, artistId: artist.id, billing: "HEADLINER", position: 0 },
  });
  const before = await baseline();
  const { binding, recipe } = sequence(slug, origin);
  binding.entryFetchPath = "/news/";
  binding.pageSequence = recipeBinding.parse({
    ...binding,
    pageSequence: {
      maxPages: 2,
      routes: [{ path: "/artists/", format: "html" }],
      discovery: `function parse({documents}){
        return {next:documents.length===1?[{parent:0,path:"/artists/"}]:[]};
      }`,
    },
  }).pageSequence;
  recipe.source = `function parse({documents:[entry,page],editionYear}){
    return {candidate:{
      schemaVersion:1,festivalSlug:${JSON.stringify(slug)},sourceUrl:entry.url,fetchedAt:entry.observedAt,
      lineup:cheerio.load(page.body)("li").toArray().map(node=>node.children[0].data),
      status:"partial",artistListMode:"additive",lineupScope:"announcement",
      observedEditionYears:[editionYear],warnings:[],
      evidence:[page,entry].map((doc,i)=>({field:i?"status":"lineup",sourceUrl:doc.url,observedAt:doc.observedAt})),
    }};
  }`;
  recipe.verification = `function parse({documents,editionYear}){
    const [entry,page]=documents;
    if(!entry.body.includes("First wave "+editionYear)||!page.body.includes("Roster "+editionYear))
      return {status:"withheld"};
    const lineup=Array.from(page.body.matchAll(/<li>([^<]+)<\\/li>/g),m=>m[1]);
    return {status:"confirmed",editionYear,requiredFields:["lineup","status"],warnings:[],
      artistListMode:"additive",lineupScope:"announcement",
      documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
      claims:[{field:"lineup",role:page.stepId,value:lineup,excerpt:lineup.join(", ")},
        {field:"status",role:entry.stepId,value:"partial",excerpt:"First wave "+editionYear}]};
  }`;
  const { targetFor } = await reviewCompleteProgram(
    fixture,
    { binding, recipe },
    { lineup: "page-1", status: "entry" },
    ["manualReview", "publication", "provider", "otherNotifications"],
  );
  const added = "New " + slug;
  const request = () => async (target: string) => {
    assert([origin + "/news/", origin + "/artists/"].includes(target));
    const html = target.endsWith("/news/")
      ? "First wave 2027"
      : `Roster 2027<ul><li>${artist.name}</li><li>${added}</li></ul>`;
    return new Response("<main>" + html + "</main>", { headers: { "content-type": "text/html" } });
  };
  const select = {
    ...scope,
    expectedGeneration: 0,
    reason: "Verify a sealed announcement",
    target: await targetFor({ revision: null, generation: 0 }, request),
  };
  await changeRecipeActivation(databaseOf(db), select);
  return { ...fixture, request, before, added, select, targetFor };
}

function scheduledRun(
  scope: Awaited<ReturnType<typeof sourceFixture>>["scope"],
  request: NonNullable<Parameters<typeof executeDueRecipe>[3]>,
) {
  return async () => {
    const lease = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    return executeDueRecipe(
      databaseOf(db),
      lease,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      request,
    );
  };
}

/** Run a step while the database stores another value than the observed one. */
async function withCorruptEvidence(field: "lineup" | "ticketStatus", step: () => Promise<unknown>) {
  await db.$executeRawUnsafe(`CREATE FUNCTION fixture_corruption() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN NEW."observedValue" = '["Unrelated name"]'; RETURN NEW; END; $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER fixture_corruption BEFORE INSERT ON "IngestionEvidence"
    FOR EACH ROW WHEN (NEW.field = '${field}') EXECUTE FUNCTION fixture_corruption()`);
  try {
    await step();
  } finally {
    await db.$executeRawUnsafe("DROP FUNCTION fixture_corruption() CASCADE");
  }
}

test("a sealed announcement publishes the reviewed roster once and retains billing", async (t) => {
  const { scope, slug, actorId, request, before, baseline, where, added } = await activateRoster(t);
  const { receipt, ask } = await assertFirstCheck(scope, actorId);
  const run = scheduledRun(scope, request);
  await assert.rejects(
    withCorruptEvidence("lineup", run),
    /does not match the persisted candidate evidence/,
  );
  assert.deepEqual(await baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
  const failed = await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  assert.equal(failed.lastError, "post_attempt_error");
  const result = await run();
  assert(result.status === "published", JSON.stringify(result));
  const completed = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual(await ask(), receipt);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), completed);
  const after = await baseline();
  assert.deepEqual(after.lineup.slice(0, -1), before.lineup);
  assert.equal(after.lineup.at(-1)?.artist.name, added);
  const newcomer = await db.artist.findUniqueOrThrow({
    where: { id: after.lineup.at(-1)?.artistId },
  });
  assert.equal(newcomer.identityState, "UNRESOLVED");
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  assert.deepEqual(await run(), { status: "unchanged" });
  assert.deepEqual(await baseline(), after);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
  assert.deepEqual(
    await db.catalogPlaylistRefresh.findMany({
      where: { festivalSlug: slug },
      select: { publicationId: true, status: true, attempts: true },
    }),
    [{ publicationId: result.publicationId, status: "PENDING", attempts: 0 }],
  );
});

const announcementMode = 'artistListMode:"additive",lineupScope:"announcement",';

const emptyArtist = {
  identityState: "LINKED" as const,
  aliases: [],
  genres: [],
  topTracks: [],
  recentSetlists: [],
  freshness: {},
};

function fullAnnouncementFixture(
  { slug, origin }: Awaited<ReturnType<typeof sourceFixture>>,
  artistsPath = "/artists/",
) {
  const { binding, recipe } = sequence(slug, origin);
  binding.revision = recipe.revision = 2;
  binding.pageSequence = recipeBinding.parse({
    ...binding,
    pageSequence: {
      maxPages: 3,
      routes: [
        { path: artistsPath, format: "html" },
        { path: "/product.js", format: "json" },
      ],
      discovery: `function parse({documents}){
        return {next:documents.length===1?[{parent:0,path:"${artistsPath}"},{parent:0,path:"/product.js"}]:[]};
      }`,
    },
  }).pageSequence;
  const roles = {
    startDate: "entry",
    endDate: "entry",
    headliners: "page-1",
    lineup: "page-1",
    status: "page-1",
    ticketsUrl: "page-2",
    ticketStatus: "page-2",
  };
  recipe.source = `function parse({documents,editionYear}){
    const [entry,artists,stock]=documents, [startDate,endDate]=entry.body.split(" ");
    const [lead,act]=artists.body.split("|"), offer=JSON.parse(stock.body);
    const facts={startDate,endDate,headliners:[lead],lineup:[act],status:"partial",
      ticketsUrl:offer.link,ticketStatus:offer.stock};
    return {candidate:{
      schemaVersion:1,festivalSlug:${JSON.stringify(slug)},sourceUrl:entry.url,fetchedAt:entry.observedAt,
      ...facts,artistListMode:"additive",lineupScope:"announcement",observedEditionYears:[editionYear],warnings:[],
      evidence:Object.keys(facts).map((field,i)=>{
        const doc=i<2?entry:i<5?artists:stock;
        return {field,sourceUrl:doc.url,observedAt:doc.observedAt};
      }),
    }};
  }`;
  recipe.verification = `function parse({documents,editionYear}){
    const [dates,artists,stock]=documents, offer=JSON.parse(stock.body);
    const [start,end]=dates.body.split(" ");
    if(start!=="${startDate}"||!end.startsWith(editionYear+"-")||!artists.body.endsWith("|Wave "+editionYear)||
        offer.type!=="Weekend "+editionYear||offer.stock!=="available")return {status:"withheld"};
    const [lead,act]=artists.body.split("|"),roles=${JSON.stringify(roles)};
    const values=[start,end,[lead],[act],"partial",offer.link,"available"];
    return {status:"confirmed",editionYear,requiredFields:Object.keys(roles).slice(0,5),
      warnings:[],ordinaryAdmission:true,
      artistListMode:"additive",lineupScope:"announcement",
      documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
      claims:Object.keys(roles).map((field,i)=>({field,role:roles[field],value:values[i],excerpt:String(values[i])}))};
  }`;
  const lead = "Lead " + slug,
    act = "Support " + slug,
    link = origin + "/tickets/";
  const requestFor =
    (end: string, repeated = false) =>
    () =>
    async (target: string) => {
      const product = target === origin + "/product.js";
      const body = product
        ? JSON.stringify({ type: "Weekend 2027", link, stock: "available" })
        : target === origin + artistsPath
          ? [lead, act, ...(repeated ? [act] : []), "Wave 2027"].join("|")
          : startDate + " " + end;
      return new Response(body, {
        headers: { "content-type": product ? "application/json" : "text/html" },
      });
    };
  return { binding, recipe, roles, lead, act, link, requestFor };
}

async function fullAnnouncement(fixture: Awaited<ReturnType<typeof activateRoster>>) {
  const { binding, recipe, roles, lead, act, link, requestFor } = fullAnnouncementFixture(fixture);
  const { targetFor } = await reviewCompleteProgram(fixture, { binding, recipe }, roles, [
    "manualReview",
    "publication",
    "provider",
    "otherNotifications",
    "dateMovedNotification",
  ]);
  const request = requestFor(endDate);
  const target = await targetFor({ revision: 1, generation: 1 }, request);
  return { lead, act, link, request, target, requestFor, targetFor };
}

test("only a reviewed administrator selection can repair a parser and verifier on a repeated card", async (t) => {
  const fixture = await sourceFixture(t);
  const { scope, source, where, baseline, slug } = fixture;
  const { binding, recipe, roles, requestFor } = fullAnnouncementFixture(fixture);
  const old = {
    ...recipe,
    source: recipe.source.replace(
      "    const facts=",
      '    if(artists.body.split("|").length!==3) throw new Error("Repeated card");\n    const facts=',
    ),
    verification: recipe.verification
      .replace("if(start!==", 'if(artists.body.split("|").length!==3 || start!==')
      .replace(
        "Object.keys(roles).slice(0,5)",
        'Object.keys(roles).filter(field=>field!=="status")',
      ),
  };
  const registered = await reviewCompleteProgram(
    fixture,
    { binding, recipe: old },
    roles,
    ["manualReview"],
    true,
  );
  const before = await baseline();
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select the original review-only pair",
    target: await registered.targetFor({ revision: null, generation: 0 }, requestFor(endDate)),
  });
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  const claim = await claimRecipeSourceLease(databaseOf(db), {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(claim);
  assert.deepEqual(
    await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      requestFor(endDate, true),
    ),
    { status: "failed", reason: "parser_error" },
  );
  const queued = await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId);
  assert(queued?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  const inspected = await reviewProgramRepairEvent(databaseOf(db), {
    ...scope,
    operation: "inspectProgramRepairEvent",
    event,
  });
  assert(inspected.status === "readyDocuments", JSON.stringify({ status: inspected.status }));
  const { caseId } = inspected;
  const failure = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { pinId: claim.pin.attemptId },
  });
  const retained = await readProgramCaptureEvidence(
    databaseOf(db),
    {
      id: failure.id,
      actorId: scope.actorId,
    },
    new Date().toISOString(),
  );
  const manifest = readSealedRecipeManifest(failure.manifest, failure.manifestSha256);
  assert(retained.status === "verified" && manifest?.version === 3);
  const { captures, chainProof } = retained;
  assert.deepEqual(
    await runStoredRecipeVerification(
      old,
      programCaptureInput(binding, captures, chainProof),
      binding,
    ),
    { status: "parsed", value: { status: "withheld" } },
  );

  const deduplicate = (code: string) =>
    code.replace('artists.body.split("|")', '[...new Set(artists.body.split("|"))]');
  const sourceOnly = await reviewProgramRepairEvent(databaseOf(db), {
    ...scope,
    operation: "applyProgramRepairEvent",
    caseId,
    event,
    source: deduplicate(recipe.source),
  });
  assert.partialDeepStrictEqual(sourceOnly, { status: "blocked", reason: "replacementUnproven" });
  const fixed = {
    ...old,
    revision: 10,
    source: deduplicate(recipe.source),
    verification: deduplicate(old.verification).replace(
      'const [lead,act]=artists.body.split("|")',
      'const [lead,act]=[...new Set(artists.body.split("|"))]',
    ),
  };
  assert(!inspected.verification);
  assert.partialDeepStrictEqual(
    await reviewProgramRepairEvent(databaseOf(db), {
      ...scope,
      operation: "applyProgramRepairEvent",
      event,
      caseId,
      source: fixed.source,
      verification: fixed.verification,
    }),
    { status: "blocked", reason: "invalidReviewedPageReplacement" },
  );
  const acquisition = manifest.documents.map((doc) => doc.acquisition);
  async function replacementTarget(replacement: typeof fixed) {
    const review = await reviewCompleteProgram(
      fixture,
      { binding, recipe: replacement },
      roles,
      ["manualReview"],
      true,
    );
    const preview = await previewRecipeDraft(
      databaseOf(db),
      { sourceId: scope.sourceId, revision: replacement.revision },
      captures,
    );
    return review.seal({ captures, acquisition, preview }, before);
  }
  const target = await replacementTarget(fixed);
  const ordinary = { ...scope, expectedGeneration: 1, reason: "Repair both readers", target };
  const command = { ...ordinary, reviewedPageRepairCaseId: caseId };
  const backoff = await db.festivalSource.findUniqueOrThrow({ where });
  const wrongControl = await replacementTarget({
    ...fixed,
    revision: 11,
    verification: fixed.verification.replace(
      "excerpt:String(values[i])",
      'excerpt:"Changed witness"',
    ),
  });
  const editor = await db.user.create({
    data: { email: randomUUID() + "@example.test", role: "EDITOR" },
  });
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), ordinary),
    /preserve the current source authority/,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...command, actorId: editor.id }),
    /administrator/,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...command, reviewedPageRepairCaseId: "stale" }),
    /invalidCase/,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...command, target: wrongControl }),
    /healthyVerificationChanged/,
  );
  const { programEvidence } = target;
  assert("profile" in programEvidence);
  const verification = programEvidence.evidenceAuthority.storedVerification;
  assert(verification?.completeCandidate);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      ...command,
      target: {
        ...target,
        programEvidence: {
          ...programEvidence,
          evidenceAuthority: {
            ...programEvidence.evidenceAuthority,
            storedVerification: {
              ...verification,
              completeCandidate: {
                ...verification.completeCandidate,
                requiredFields: verification.completeCandidate.requiredFields.toReversed(),
              },
            },
          },
        },
      },
    }),
    /reviewedPageAuthorityChanged/,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      ...command,
      target: {
        ...target,
        captures: [
          captures[0],
          { ...captures[1], body: captures[1].body + "\n" },
          ...captures.slice(2),
        ],
      },
    }),
    /reviewedPageCapturesChanged/,
  );
  assert.equal((await readActiveStoredRecipe(databaseOf(db), source.id, "preview"))?.generation, 1);
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), command), null);
  assert.equal((await changeRecipeActivation(databaseOf(db), command)).generation, 2);
  const active = await readActiveStoredRecipe(databaseOf(db), source.id, "preview");
  assert(active);
  assert.deepEqual(active.recipe, fixed);
  assert.deepEqual(active.binding, binding);
  const receipt = await findRecipeActivationReceipt(databaseOf(db), command);
  assert(receipt);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.partialDeepStrictEqual(audit.metadata, {
    reviewedPageRepair: { caseId, failedManifestSha256: failure.manifestSha256 },
  });
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), ordinary), null);
  await assert.rejects(changeRecipeActivation(databaseOf(db), command), /activation has changed/);
  assert.deepEqual(await findRecipeActivationReceipt(databaseOf(db), command), receipt);
  assert.partialDeepStrictEqual(await db.festivalSource.findUniqueOrThrow({ where }), {
    nextRunAt: backoff.nextRunAt,
    lastAttemptAt: backoff.lastAttemptAt,
    lastSuccessAt: backoff.lastSuccessAt,
    lastError: backoff.lastError,
    consecutiveFailures: backoff.consecutiveFailures,
  });
  assert.equal(
    await db.ingestionCandidate.count({ where: { attempt: { festivalSlug: slug } } }),
    0,
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
  assert.deepEqual(await baseline(), before);
});

async function singlePageFailure(t: TestContext, missingStock = false) {
  const fixture = await sourceFixture(t);
  const { slug, origin, scope, where, baseline, edition } = fixture;
  const initial = sequence(slug, origin);
  const { pageSequence: _sequence, ...binding } = initial.binding;
  const roles = {
    startDate: "entry",
    endDate: "entry",
    status: "entry",
    ticketStatus: "entry",
    ticketsUrl: "entry",
  };
  const ticketsUrl = origin + "/tickets/";
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketStatus: "AVAILABLE", ticketsUrl },
  });
  const effects = ["publication", "dateMovedNotification", "otherNotifications"];
  const old = {
    ...initial.recipe,
    source: `function parse({editionYear,documents:[entry]}) {
      const $=cheerio.load(entry.body);
      if (!$("a.legacy-details").length) throw new Error("Missing details link");
      const [startDate,endDate]=$("time").map((_,node)=>$(node).text()).get();
      const facts={startDate,endDate,status:$("h1").attr("data-status"),
        ticketStatus:$("a.admission").attr("data-stock"),ticketsUrl:$("a.admission").attr("href")};
      return {candidate:{
        schemaVersion:1,festivalSlug:${JSON.stringify(slug)},sourceUrl:entry.url,fetchedAt:entry.observedAt,
        ...facts,warnings:[],observedEditionYears:[editionYear],
        evidence:Object.keys(facts).map(field=>({field,sourceUrl:entry.url,observedAt:entry.observedAt})),
      }};
    }`,
    verification: `function parse({editionYear,documents:[doc]}) {
      const $=cheerio.load(doc.body);
      if (!$("a.legacy-details").length || !$("h1").text().includes("Edition "+editionYear))
        return {status:"withheld"};
      const values=[$("time").first().text(),$("time").last().text(),$("h1").attr("data-status"),
        $("a.admission").attr("data-stock"),$("a.admission").attr("href")];
      return {status:"confirmed",editionYear,requiredFields:["startDate","endDate"],warnings:[],
        ordinaryAdmission:true,documents:[{role:doc.stepId,url:doc.url,observedAt:doc.observedAt}],
        claims:${JSON.stringify(Object.keys(roles))}.map((field,i)=>({
          field,role:doc.stepId,value:values[i],excerpt:String(values[i]),
        }))};
    }`,
  };
  // The parser still reads dates and the link. Only the independent witness relied on the removed layout.
  if (missingStock)
    old.source = old.source
      .replace('if (!$("a.legacy-details").length)', 'if (!$("time").length)')
      .replace(
        "return {candidate:",
        "if (!facts.ticketStatus) delete facts.ticketStatus; return {candidate:",
      );
  const healthyPage = `<main><h1 data-status="partial">Edition 2027</h1>
    <time>${startDate}</time><time>${endDate}</time><a class="legacy-details" href="/old/">Details</a>
    <a class="admission" href="${ticketsUrl}" data-stock="available">Weekend admission available</a></main>`;
  const changed = healthyPage.replace('<a class="legacy-details" href="/old/">Details</a>', "");
  const failedPage = missingStock
    ? changed.replace(' data-stock="available">Weekend admission available', ">Tickets")
    : changed;
  const request = (body: string) => () => async (url: string) => {
    assert.equal(url, origin + "/en/");
    return new Response(body, { headers: { "content-type": "text/html" } });
  };
  const registered = await reviewCompleteProgram(fixture, { binding, recipe: old }, roles, effects);
  const before = await baseline();
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select the original direct entry",
    target: await registered.targetFor({ revision: null, generation: 0 }, request(healthyPage)),
  });
  async function observe(body: string) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      request(body),
    );
    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: claim.pin.attemptId },
    });
    return { result, capture, attemptId: claim.pin.attemptId };
  }
  const healthy = await observe(healthyPage);
  assert.deepEqual(healthy.result, { status: "unchanged" });
  const failed = await observe(failedPage);
  assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
  const queued = await readRecipeImportEvent(databaseOf(db), failed.attemptId);
  assert(queued?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  const inspected = await reviewProgramRepairEvent(databaseOf(db), {
    ...scope,
    operation: "inspectProgramRepairEvent",
    event,
  });
  assert(inspected.status === "ready", JSON.stringify({ status: inspected.status }));
  assert.equal(inspected.healthy.text, healthyPage);
  assert.equal(inspected.failed.text, failedPage);
  const { caseId } = inspected;
  const retained = await readProgramCaptureEvidence(
    databaseOf(db),
    { id: failed.capture.id, actorId: scope.actorId },
    new Date().toISOString(),
  );
  const manifest = readSealedRecipeManifest(failed.capture.manifest, failed.capture.manifestSha256);
  assert(retained.status === "verified" && manifest?.version === 3);
  const { captures } = retained;
  const acquisition = manifest.documents.map((doc) => doc.acquisition);
  assert.deepEqual(
    await runStoredRecipeVerification(old, programCaptureInput(binding, captures), binding),
    { status: "parsed", value: { status: "withheld" } },
  );
  const fixed = {
    ...old,
    revision: 10,
    source: old.source.replace('if (!$("a.legacy-details").length)', 'if ($("time").length !== 2)'),
    verification: old.verification.replace('!$("a.legacy-details").length || ', ""),
  };
  if (missingStock) {
    fixed.source = old.source.replace('!$("time").length', '$("time").length !== 2');
    fixed.verification = fixed.verification
      .replace("ordinaryAdmission:true", "...(values[3] && {ordinaryAdmission:true})")
      .replace("}))};", "})).filter(claim=>claim.value!==undefined)};");
  }
  assert.partialDeepStrictEqual(
    await reviewProgramRepairEvent(databaseOf(db), {
      ...scope,
      operation: "applyProgramRepairEvent",
      caseId,
      event,
      source: fixed.source,
    }),
    { status: "blocked", reason: "replacementUnproven" },
  );
  return {
    fixture,
    binding,
    effects,
    roles,
    healthyPage,
    fixed,
    old,
    inspected,
    event,
    caseId,
    failed,
    healthy,
    failedPage,
    captures,
    acquisition,
    before,
    observe,
    ticketsUrl,
  };
}

test("a repair event selects both readers when only dates and the ticket link remain", async (t) => {
  const {
    fixture,
    binding,
    fixed,
    old,
    inspected,
    event,
    caseId,
    failed,
    healthy,
    failedPage,
    captures,
    before,
    observe,
    ticketsUrl,
  } = await singlePageFailure(t, true);
  const { scope, where, baseline, slug } = fixture;
  const apply = {
    ...scope,
    operation: "applyProgramRepairEvent" as const,
    caseId,
    event,
    source: fixed.source,
    verification: fixed.verification,
  };
  const { legacyReviewAfter: _fence, ...backoff } = await db.festivalSource.findUniqueOrThrow({
    where,
  });
  assert.equal(
    (await reviewProgramRepairEvent(databaseOf(db), { ...apply, caseId: "unrelated" })).status,
    "blocked",
  );
  for (const [verification, reason] of [
    [old.verification, "invalidReviewedPageReplacement"],
    [
      fixed.verification.replace("excerpt:String(values[i])", 'excerpt:"changed"'),
      "healthyVerificationChanged",
    ],
    [fixed.verification.replace("values[3] &&", "true &&"), "replacementUnproven"],
  ]) {
    assert.partialDeepStrictEqual(
      await reviewProgramRepairEvent(databaseOf(db), { ...apply, verification }),
      {
        status: "blocked",
        reason,
      },
    );
  }
  assert.equal((await readActiveStoredRecipe(databaseOf(db), where.id, "preview"))?.generation, 1);
  const inventedStock = (code: string) =>
    code.replace('attr("data-stock")', 'attr("data-stock") || "available"');
  assert.partialDeepStrictEqual(
    await reviewProgramRepairEvent(databaseOf(db), {
      ...apply,
      source: inventedStock(fixed.source),
      verification: inventedStock(fixed.verification),
    }),
    { status: "blocked", reason: "replacementUnproven" },
  );
  // Both readers agree on the new page, but it does not link to this address.
  const inventedLink = (code: string) =>
    code.replace('attr("href")', 'attr("href")+($("a.legacy-details").length ? "" : "vip/")');
  assert.partialDeepStrictEqual(
    await reviewProgramRepairEvent(databaseOf(db), {
      ...apply,
      source: inventedLink(fixed.source),
      verification: inventedLink(fixed.verification),
    }),
    { status: "blocked", reason: "factsNotOnPage", detail: "ticketsUrl" },
  );
  const result = await reviewProgramRepairEvent(databaseOf(db), apply);
  assert(result.status === "applied", JSON.stringify(result));
  assert.deepEqual(inspected.verification, {
    text: old.verification,
    sha256: sha256Text(old.verification),
  });
  assert.equal(result.verificationSha256, sha256Text(fixed.verification));
  assert.equal(result.generation, 2);
  assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), apply), result);
  for (const verification of [undefined, old.verification, fixed.verification + " "])
    assert.deepEqual(await reviewProgramRepairEvent(databaseOf(db), { ...apply, verification }), {
      status: "blocked",
      reason: "repairAlreadyApplied",
      noReply: true,
    });
  const active = await readActiveStoredRecipe(databaseOf(db), where.id, "preview");
  assert(active);
  assert.deepEqual(active.recipe, { ...fixed, revision: result.revision });
  assert.deepEqual(active.binding, binding);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: result.auditId } });
  assert.partialDeepStrictEqual(audit.metadata, {
    programRepair: {
      caseId,
      eventId: event.eventId,
      verificationSha256: result.verificationSha256,
    },
    reviewedPageRepair: {
      caseId,
      failedManifestSha256: failed.capture.manifestSha256,
      healthyManifestSha256: healthy.capture.manifestSha256,
    },
  });
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where, omit: { legacyReviewAfter: true } }),
    backoff,
  );
  const preview = await previewRecipeDraft(
    databaseOf(db),
    { sourceId: where.id, revision: result.revision },
    captures,
  );
  assert("status" in preview && preview.status === "parsed");
  assert.partialDeepStrictEqual(preview.value, { candidate: { startDate, endDate, ticketsUrl } });
  assert.equal(
    Reflect.has((preview.value as { candidate: object }).candidate, "ticketStatus"),
    false,
  );
  assert.deepEqual((await observe(failedPage)).result, { status: "unchanged" });
  assert.deepEqual(await baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
  assert.equal(await db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }), 0);
});

test("a reviewed pair repairs the single HTML entry while preserving its publication scope", async (t) => {
  const {
    fixture,
    binding,
    effects,
    roles,
    healthyPage,
    fixed,
    caseId,
    failed,
    healthy,
    failedPage,
    captures,
    acquisition,
    before,
    observe,
  } = await singlePageFailure(t);
  const { scope, where, baseline, slug } = fixture;
  async function replacementTarget(replacement: typeof fixed, approvedEffects = effects) {
    const review = await reviewCompleteProgram(
      fixture,
      { binding, recipe: replacement },
      roles,
      approvedEffects,
    );
    const preview = await previewRecipeDraft(
      databaseOf(db),
      { sourceId: scope.sourceId, revision: replacement.revision },
      captures,
    );
    return review.seal({ captures, acquisition, preview }, await baseline());
  }
  const target = await replacementTarget(fixed);
  const ordinary = { ...scope, expectedGeneration: 1, reason: "Repair both entry readers", target };
  const command = { ...ordinary, reviewedPageRepairCaseId: caseId };
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), ordinary),
    /preserve the current source authority/,
  );
  const changedEffects = await replacementTarget({ ...fixed, revision: 11 }, [
    ...effects,
    "manualReview",
  ]);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...command, target: changedEffects }),
    /reviewedPageAuthorityChanged/,
  );
  const changedWitness = await replacementTarget({
    ...fixed,
    revision: 12,
    verification: fixed.verification.replace(
      "excerpt:String(values[i])",
      'excerpt:"Changed witness"',
    ),
  });
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...command, target: changedWitness }),
    /healthyVerificationChanged/,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      ...command,
      target: { ...target, captures: [{ ...captures[0], body: healthyPage }] },
    }),
    /reviewedPageCapturesChanged/,
  );
  assert.equal((await readActiveStoredRecipe(databaseOf(db), where.id, "preview"))?.generation, 1);
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), command), null);
  const { legacyReviewAfter: _fence, ...backoff } = await db.festivalSource.findUniqueOrThrow({
    where,
  });
  const selected = await changeRecipeActivation(databaseOf(db), command);
  assert.equal(selected.generation, 2);
  const active = await readActiveStoredRecipe(databaseOf(db), where.id, "preview");
  assert(active);
  assert.deepEqual(active.recipe, fixed);
  assert.deepEqual(active.binding, binding);
  const receipt = await findRecipeActivationReceipt(databaseOf(db), command);
  assert(receipt);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.partialDeepStrictEqual(audit.metadata, {
    reviewedPageRepair: {
      caseId,
      failedManifestSha256: failed.capture.manifestSha256,
      healthyManifestSha256: healthy.capture.manifestSha256,
    },
  });
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), ordinary), null);
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where, omit: { legacyReviewAfter: true } }),
    backoff,
  );
  assert.deepEqual(await baseline(), before);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
  assert.equal(await db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }), 0);
  assert.deepEqual((await observe(failedPage)).result, { status: "unchanged" });
  assert.deepEqual(await baseline(), before);
});

test("a full page recipe replaces only the approved roster and rolls back without legacy", async (t) => {
  const fixture = await activateRoster(t);
  const { scope, where, baseline, slug, select, before } = fixture;
  const prior = await findRecipeActivationReceipt(databaseOf(db), select);
  assert(prior);
  const now = new Date(),
    nextRunAt = new Date(now.getTime() + 86400_000);
  await db.festivalSource.update({
    where,
    data: { lastAttemptAt: now, lastSuccessAt: now, nextRunAt },
  });
  const { target, request, link, lead, act, requestFor, targetFor } =
    await fullAnnouncement(fixture);
  const replace = {
    ...scope,
    expectedGeneration: 1,
    reason: "Restore complete announcement",
    target,
  };
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), replace),
    RecipeSelectionConflictError,
  );
  const upgrade = { ...replace, replacesSelectionAuditId: prior.id };
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...upgrade, replacesSelectionAuditId: "stale" }),
    RecipeSelectionConflictError,
  );
  const due = () => db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  await due();
  const claim = await claimRecipeSourceLease(databaseOf(db), {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(claim);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), upgrade),
    RecipeSelectionConflictError,
  );
  assert(await releaseOwnedSourceLease(databaseOf(db), claim.lease));
  await db.festivalSource.update({ where, data: { nextRunAt } });
  await changeRecipeActivation(databaseOf(db), upgrade);
  const receipt = await findRecipeActivationReceipt(databaseOf(db), upgrade);
  assert.equal(receipt?.generation, 2);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.partialDeepStrictEqual(audit.metadata, { replacesSelectionAuditId: prior.id });
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), replace), null);
  assert.deepEqual((await db.festivalSource.findUniqueOrThrow({ where })).nextRunAt, nextRunAt);
  const run = scheduledRun(scope, request);
  await due();
  await assert.rejects(
    withCorruptEvidence("ticketStatus", run),
    /does not match the persisted candidate evidence/,
  );
  assert.deepEqual(await baseline(), before);
  assert.equal((await due()).lastError, "post_attempt_error");
  const result = await run();
  assert.equal(result.status, "published");
  const after = await baseline();
  assert.equal(after.tickets.ticketStatus, "AVAILABLE");
  assert.equal(after.tickets.ticketsUrl, link);
  assert.deepEqual(after.lineup[0], before.lineup[0]);
  assert.deepEqual(
    after.lineup.slice(1).map((x) => [x.artist.name, x.billing]),
    [
      [lead, "HEADLINER"],
      [act, "LINEUP"],
    ],
  );
  await due();
  assert.deepEqual(await run(), { status: "unchanged" });
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
  const rollback = {
    ...scope,
    expectedGeneration: 2,
    reason: "Restore roster",
    replacesSelectionAuditId: receipt.id,
    target: await fixture.targetFor({ revision: 2, generation: 2 }, fixture.request),
  };
  await changeRecipeActivation(databaseOf(db), rollback);
  const active = await readActiveStoredRecipe(databaseOf(db), scope.sourceId, "preview");
  assert.equal(active?.revision, 1);
  assert.equal(active?.generation, 3);
  assert.deepEqual(await baseline(), after);

  const restored = await findRecipeActivationReceipt(databaseOf(db), rollback);
  assert(restored);
  await changeRecipeActivation(databaseOf(db), {
    ...upgrade,
    expectedGeneration: 3,
    replacesSelectionAuditId: restored.id,
    target: await targetFor({ revision: 1, generation: 3 }, request),
  });
  await due();
  assert.deepEqual(await scheduledRun(scope, requestFor(revised))(), { status: "reviewPending" });
  assert.deepEqual(await baseline(), after);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
});

test("a registered source that never ran gets its first check at once", async (t) => {
  const { scope, source, actorId, request } = await activateRoster(t);
  assert.deepEqual([source.lastAttemptAt, source.lastSuccessAt], [null, null]);
  const { receipt, ask } = await assertFirstCheck(scope, actorId, null);
  assert.equal((await scheduledRun(scope, request)()).status, "published");
  assert.deepEqual(await ask(), receipt);
});

test("replacing a recipe before its first check restores the normal cadence", async (t) => {
  const { scope, actorId, where } = await activateRoster(t);
  const { receipt, ask } = await assertFirstCheck(scope, actorId);
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 1,
    reason: "Cancel the selected recipe before collection",
    target: null,
  });
  await assert.rejects(ask(), /first check/i);
  const source = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(source.nextRunAt?.toISOString(), receipt.originalNextRunAt);
});

test("each new selection gets one first check, also after a failure of the replaced recipe", async (t) => {
  const { scope, actorId, where, request, targetFor } = await activateRoster(t);
  const attemptedAt = new Date();
  await db.recipeAttemptPin.create({
    data: {
      id: randomUUID(),
      sourceId: scope.sourceId,
      revision: 1,
      generation: 1,
      claimedAt: attemptedAt,
    },
  });
  const change = { ...scope, reason: "Replace the failing recipe" };
  await changeRecipeActivation(databaseOf(db), { ...change, expectedGeneration: 1, target: null });
  const target = await targetFor({ revision: null, generation: 2 }, request);
  await changeRecipeActivation(databaseOf(db), { ...change, expectedGeneration: 2, target });
  const command = { ...firstCheckCommand(scope), generation: 3 };
  // The claim of the first recipe recorded no attempt, so it was deferred and the date is its retry deadline.
  await assert.rejects(
    scheduleFirstCheck(databaseOf(db), command, actorId),
    RecipeSelectionConflictError,
  );
  const failed = await db.festivalSource.update({
    where,
    data: {
      lastAttemptAt: attemptedAt,
      lastError: "fetch_error",
      failureStartedAt: attemptedAt,
      consecutiveFailures: 3,
      nextRunAt: new Date(attemptedAt.getTime() + 7 * 86400_000),
    },
  });
  const receipt = await scheduleFirstCheck(databaseOf(db), command, actorId);
  const due = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(due.nextRunAt?.toISOString(), receipt.scheduledAt);
  assert.equal(due.consecutiveFailures, failed.consecutiveFailures);
  assert.equal((await scheduledRun(scope, request)()).status, "published");
  const done = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(done.consecutiveFailures, 0);
  assert.deepEqual(await scheduleFirstCheck(databaseOf(db), command, actorId), receipt);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), done);
});

test("a previous claim consumes the first check even after the review pin clears", async (t) => {
  const { scope, actorId, where } = await activateRoster(t);
  const claimedAt = new Date();
  const nextRunAt = new Date(claimedAt.getTime() + 60_000);
  const pin = await db.recipeAttemptPin.create({
    data: { id: randomUUID(), sourceId: scope.sourceId, revision: 1, generation: 1, claimedAt },
  });
  for (const reviewPinId of [pin.id, null]) {
    const source = await db.festivalSource.update({
      where,
      data: { lastAttemptAt: claimedAt, lastSuccessAt: claimedAt, nextRunAt, reviewPinId },
    });
    await assert.rejects(
      scheduleFirstCheck(databaseOf(db), firstCheckCommand(scope), actorId),
      /first check/i,
    );
    assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), source);
  }
});

test("a healthy source can be checked again without another selection", async (t) => {
  const { scope, actorId, where } = await activateRoster(t);
  const hour = 3600_000;
  const checkedAt = new Date(Date.now() - hour);
  const nextRunAt = new Date(checkedAt.getTime() + 86400_000);
  await db.recipeAttemptPin.create({
    data: {
      id: randomUUID(),
      sourceId: scope.sourceId,
      revision: 1,
      generation: 1,
      claimedAt: checkedAt,
    },
  });
  const healthy = { lastAttemptAt: checkedAt, lastSuccessAt: checkedAt, nextRunAt };
  const ask = () =>
    recheckRecipeSource(
      databaseOf(db),
      { operation: "recheckSource", sourceId: scope.sourceId, reason: "A new artist alias" },
      actorId,
    );
  for (const refused of [
    { lastError: "fetch_error", failureStartedAt: checkedAt, consecutiveFailures: 1 },
    { leaseOwner: "other", leaseExpiresAt: nextRunAt },
  ]) {
    await db.festivalSource.update({ where, data: { ...healthy, ...refused } });
    await assert.rejects(ask(), RecipeSelectionConflictError);
    await db.festivalSource.update({
      where,
      data: {
        ...healthy,
        lastError: null,
        failureStartedAt: null,
        consecutiveFailures: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });
  }
  const receipt = await ask();
  assert.equal(receipt.originalNextRunAt, nextRunAt.toISOString());
  assert.deepEqual([receipt.revision, receipt.generation], [1, 1]);
  const due = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(due.nextRunAt?.toISOString(), receipt.scheduledAt);
  assert.equal(await db.adminAuditEntry.count({ where: { id: receipt.auditId } }), 1);
  // The source is due now, so there is nothing more to request.
  await assert.rejects(ask(), RecipeSelectionConflictError);

  // Right after a check the request is accepted, and the site gets its pause of ten minutes.
  const justNow = new Date();
  await db.festivalSource.update({
    where,
    data: { ...healthy, lastAttemptAt: justNow, lastSuccessAt: justNow },
  });
  const waiting = new Date(justNow.getTime() + 600_000).toISOString();
  assert.equal((await ask()).scheduledAt, waiting);
  // A repeated request does not move it.
  assert.equal((await ask()).scheduledAt, waiting);
});

for (const billed of ["headliners", "lineup"] as const) {
  test(`a bill that names only ${billed} gets the roster decision`, async (t) => {
    const fixture = await sourceFixture(t);
    const { actorId, scope, where, baseline, edition, slug, origin, url } = fixture;
    // Visitors can read the ordinary bill, but not the data file with the headliners.
    const artistsPath = billed === "lineup" ? "/artists/" : "/artists.js";
    const { binding, recipe, roles, lead, act, requestFor } = fullAnnouncementFixture(
      fixture,
      artistsPath,
    );
    const { headliners, lineup, ...common } = roles;
    const { startDate: start, endDate: end, ...rest } = common;
    const bill: Record<string, string> = billed === "lineup" ? { lineup } : { headliners };
    const documentRoles = { startDate: start, endDate: end, ...bill, ...rest };
    // An unranked page repeats the known headliner next to the new act.
    const names = billed === "lineup" ? "[lead,act]" : "[lead]";
    recipe.source = recipe.source
      .replace("headliners:[lead],lineup:[act]", `${billed}:${names}`)
      .replace("i<5", "i<4");
    recipe.verification = recipe.verification
      .replace(JSON.stringify(roles), JSON.stringify(documentRoles))
      .replace("[lead],[act]", names)
      .replace(
        "Object.keys(roles).slice(0,5)",
        'Object.keys(roles).filter(field=>field!=="status")',
      );
    if (billed === "lineup") {
      await db.lineupEntry.create({
        data: {
          edition: { connect: { id: edition.id } },
          artist: { create: { slug: "artist-" + randomUUID(), name: lead, ...emptyArtist } },
          billing: "HEADLINER",
          position: 0,
        },
      });
      // The further act ends this record, and the receipt must stay valid.
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { completeness: "COMPLETE" },
      });
    }
    const { targetFor } = await reviewCompleteProgram(
      fixture,
      { binding, recipe },
      documentRoles,
      ["manualReview", "publication", "provider", "otherNotifications", "dateMovedNotification"],
      "lineupChanges",
    );
    const request = requestFor(endDate);
    await changeRecipeActivation(databaseOf(db), {
      ...scope,
      expectedGeneration: 0,
      reason: "Select a source with one billing group",
      target: await targetFor({ revision: null, generation: 0 }, request),
    });
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    assert.deepEqual(await scheduledRun(scope, request)(), { status: "reviewPending" });
    const { reviewPinId } = await db.festivalSource.findUniqueOrThrow({ where });
    const queued = await readRecipeImportEvent(databaseOf(db), reviewPinId!);
    assert(queued?.profile === "candidate" && queued.decision === "pageRosterAdditions");
    const event = programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
    );
    const { reviewProgramRosterEvent } =
      await import("../lib/ingestion/recipes/program-roster-review.ts");
    const ready = await reviewProgramRosterEvent(databaseOf(db), { actorId, event });
    assert(ready.status === "ready", JSON.stringify(ready));
    const { decisionSha256 } = ready.intent;
    const approved = await reviewProgramRosterEvent(databaseOf(db), {
      actorId,
      event,
      decisionSha256,
    });
    assert(approved.status === "approved");
    assert.deepEqual(
      await reviewProgramRosterEvent(databaseOf(db), { actorId, event, decisionSha256 }),
      approved,
    );
    assert.equal((await baseline()).completeness, "PARTIAL");
    const [{ evidence }] = ready.additions;
    assert.equal(evidence.sourceUrl, origin + artistsPath);
    const [note, ...others] = await db.editionProvenance.findMany({
      where: { editionId: edition.id },
    });
    assert.deepEqual(others, []);
    assert.equal(note.field, billed);
    assert.equal(note.url, billed === "lineup" ? evidence.sourceUrl : url);
    assert.equal(note.checkedAt.toISOString(), evidence.observedAt);
    // Only the bill without a known act is the first line-up of this edition.
    assert.deepEqual(
      await db.catalogPlaylistRefresh.findMany({
        where: { festivalSlug: slug },
        select: { publicationId: true, status: true },
      }),
      billed === "headliners" ? [{ publicationId: approved.publicationId, status: "PENDING" }] : [],
    );
    assert.deepEqual(
      (await baseline()).lineup.map(({ artist, billing }) => [artist.name, billing]).sort(),
      [[lead, "HEADLINER"], ...(billed === "lineup" ? [[act, "LINEUP"]] : [])],
    );
  });
}

for (const mode of [
  "queues an exact",
  "recovers a held",
  "with publishing facts queues an exact",
  "with a complete roster of a confirmed edition queues an exact",
  "with a first line-up queues an exact",
]) {
  test(`manual page-sequence billing ${mode} roster review`, async (t) => {
    const recovery = mode === "recovers a held";
    const publishes = mode.startsWith("with");
    const complete = mode.includes("complete");
    const first = mode.includes("first");
    // A page may show no artists yet, so its approved scope cannot require them.
    const optional = first ? ["status", "lineup"] : complete ? [] : ["status"];
    const { PROVIDER_REVIEW_WARNING } = await import("../lib/ingestion/policy.ts");
    const fixture = await sourceFixture(t);
    const { actorId, scope, where, baseline, slug, edition } = fixture;
    const { binding, recipe, roles, lead, act, link, requestFor } =
      fullAnnouncementFixture(fixture);
    const warning = JSON.stringify(publishes ? [] : [PROVIDER_REVIEW_WARNING]);
    recipe.source = recipe.source
      .replace("lineup:[act]", 'lineup:act.split(";")')
      .replace("warnings:[]", `warnings:${warning}`);
    recipe.verification = recipe.verification
      .replace("[lead],[act]", '[lead],act.split(";")')
      .replace("warnings:[]", `warnings:${warning}`)
      .replace(
        "Object.keys(roles).slice(0,5)",
        `Object.keys(roles).filter(field=>!${JSON.stringify(optional)}.includes(field))`,
      );

    if (complete)
      for (const part of ["source", "verification"] as const) {
        assert(recipe[part]?.includes(announcementMode));
        recipe[part] = recipe[part].replace(announcementMode, "");
      }

    const retained = "Retained " + slug;
    const existing = "Known " + slug;
    const existingBilling = existing.toUpperCase();
    const reordered = "Reordered " + slug;
    const omitted = "Omitted " + slug;
    for (const [name, billing, position] of [
      [lead, "HEADLINER", 3],
      [retained, "LINEUP", 1],
      [reordered, "LINEUP", 2],
      [omitted, "LINEUP", 4],
      [existing, null, null],
    ] as const) {
      const artist = await db.artist.create({
        data: {
          slug: "artist-" + randomUUID(),
          name,
          ...emptyArtist,
        },
      });
      if (billing && position !== null) {
        await db.lineupEntry.create({
          data: { editionId: edition.id, artistId: artist.id, billing, position },
        });
      }
    }
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: first ? { status: "TBA" } : { ticketsUrl: link, ticketStatus: "AVAILABLE" },
    });
    // The bill calls itself partial. An editor's confirmed status must neither block it nor change.
    if (complete)
      await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "CONFIRMED" } });
    const before = await baseline();
    const { targetFor } = await reviewCompleteProgram(
      fixture,
      { binding, recipe },
      roles,
      publishes
        ? ["manualReview", "publication", "provider", "otherNotifications", "dateMovedNotification"]
        : ["manualReview"],
      publishes ? "lineupChanges" : true,
      optional,
    );
    const request =
      (end = endDate): ReturnType<typeof requestFor> =>
      () =>
      async (url: string) => {
        const response = await requestFor(end)()(url);
        if (!url.endsWith("/artists/")) return response;
        return new Response(
          (await response.text()).replace(
            act,
            [reordered, existingBilling, act, retained, ...(complete ? [omitted] : [])].join(";"),
          ),
          {
            headers: response.headers,
          },
        );
      };
    await changeRecipeActivation(databaseOf(db), {
      ...scope,
      expectedGeneration: 0,
      reason: "Select a review-only complete billing page sequence",
      target: await targetFor({ revision: null, generation: 0 }, request()),
    });
    async function observe(end = endDate) {
      await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
      assert.deepEqual(await scheduledRun(scope, request(end))(), { status: "reviewPending" });
      const { reviewPinId } = await db.festivalSource.findUniqueOrThrow({ where });
      assert(reviewPinId);
      const queued = await readRecipeImportEvent(databaseOf(db), reviewPinId);
      assert(queued?.profile === "candidate");
      return {
        queued,
        event: programCandidateReviewEvent.parse(
          (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
        ),
      };
    }
    const mixed = await observe(revised);
    assert.equal(mixed.event.decision, "completeCandidateHold");
    assert.deepEqual(await baseline(), before);

    // Reproduce a durable legacy hold while blocking the new roster route without changing the baseline.
    if (recovery) {
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { finalLineupFingerprint: "f".repeat(64) },
      });
    }
    const observed = await observe();
    assert.equal(
      observed.queued.decision,
      recovery ? "completeCandidateHold" : "pageRosterAdditions",
    );
    const { reviewProgramRosterEvent, requeuePageSequenceRoster } =
      await import("../lib/ingestion/recipes/program-roster-review.ts");
    let event = observed.event;
    let checkHold: (() => Promise<void>) | undefined;
    if (recovery) {
      const inspect = { operation: "inspectProgramCandidateEvent" as const, actorId, event };
      const ready = await reviewProgramCandidateHold(databaseOf(db), inspect);
      assert(ready.status === "ready");
      const hold = {
        ...inspect,
        operation: "holdProgramCandidateEvent" as const,
        decisionSha256: ready.decisionSha256,
      };
      const held = await reviewProgramCandidateHold(databaseOf(db), hold);
      assert(held.status === "held");
      const requeue = { actorId, event, holdAuditId: held.auditId };
      assert.equal((await requeuePageSequenceRoster(databaseOf(db), requeue)).status, "blocked");
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { finalLineupFingerprint: null },
      });
      assert.equal(
        (await requeuePageSequenceRoster(databaseOf(db), { ...requeue, holdAuditId: "wrong" }))
          .status,
        "blocked",
      );
      const recovered = await requeuePageSequenceRoster(databaseOf(db), requeue);
      assert(recovered.status === "queued");
      assert.deepEqual(await requeuePageSequenceRoster(databaseOf(db), requeue), recovered);
      const queued = await readRecipeImportEvent(databaseOf(db), event.attemptId);
      assert(queued?.profile === "candidate" && queued.decision === "pageRosterAdditions");
      event = programCandidateReviewEvent.parse(
        (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
      );
      checkHold = async () => {
        assert.deepEqual(await requeuePageSequenceRoster(databaseOf(db), requeue), recovered);
        assert.deepEqual(await reviewProgramCandidateHold(databaseOf(db), hold), held);
        assert.deepEqual(await verifyDispatchEvent(databaseOf(db), hold.event), {
          ready: false,
          obsolete: true,
        });
      };
      await checkHold();
    }

    assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
      ready: true,
      obsolete: false,
    });
    const inspect = { actorId, event };
    assert.deepEqual(await baseline(), before);
    assert.equal(await db.artist.count({ where: { name: act } }), 0);
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(
      (await reviewProgramRosterEvent(databaseOf(db), { ...inspect, actorId: "other" })).status,
      "blocked",
    );
    const ready = await reviewProgramRosterEvent(databaseOf(db), inspect);
    assert(ready.status === "ready", JSON.stringify(ready));
    assert.deepEqual(ready.interval, { startDate, endDate });
    assert.deepEqual(
      ready.pageEvidence?.map(({ field }) => field),
      Object.keys(roles),
    );
    assert.deepEqual(
      ready.additions.map(({ field }) => field),
      ["lineup"],
    );
    assert.deepEqual(
      ready.additions[0].artists.map(({ id, name, billingText }) => [
        id === null,
        name,
        billingText,
      ]),
      [
        [false, existing, existingBilling],
        [true, act, act],
      ],
    );
    assert.deepEqual(ready.effects, ["appendRoster", "createUnresolvedArtists"]);
    const approval = { ...inspect, decisionSha256: ready.intent.decisionSha256 };
    assert.equal(
      (
        await reviewProgramRosterEvent(databaseOf(db), {
          ...approval,
          decisionSha256: "f".repeat(64),
        })
      ).status,
      "blocked",
    );
    const evidence = await db.ingestionEvidence.findFirstOrThrow({
      where: { candidateId: event.candidateId },
    });
    const evidenceRow = (excerpt: string | null) =>
      db.ingestionEvidence.update({
        where: { id: evidence.id },
        data: { excerpt },
      });
    await evidenceRow("Changed after inspection");
    assert.equal((await reviewProgramRosterEvent(databaseOf(db), approval)).status, "blocked");
    await evidenceRow(evidence.excerpt);
    await assert.rejects(
      withRefusedInserts(db, "CatalogPublication", () =>
        reviewProgramRosterEvent(databaseOf(db), approval),
      ),
      /injected insert failure/,
    );
    assert.deepEqual(await baseline(), before);
    assert.equal(await db.artist.count({ where: { name: act } }), 0);
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(
      await db.ingestionCandidate
        .findUniqueOrThrow({
          where: { id: event.candidateId },
        })
        .then(({ reviewState }) => reviewState),
      "PENDING",
    );
    const source = await db.festivalSource.findUniqueOrThrow({ where });
    const approved = await reviewProgramRosterEvent(databaseOf(db), approval);
    assert(approved.status === "approved" && approved.publicationId, JSON.stringify(approved));
    assert.deepEqual(await reviewProgramRosterEvent(databaseOf(db), approval), approved);
    assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
      ready: false,
      obsolete: true,
    });
    const after = await baseline();
    assert.deepEqual({ ...after, lineup: before.lineup }, before);
    assert.deepEqual(
      after.lineup.filter(({ position }) => position <= 4),
      before.lineup,
    );
    assert.deepEqual(
      after.lineup
        .filter(({ position }) => position > 4)
        .map(({ artist, position }) => [artist.name, position]),
      [
        [existing, 5],
        [act, 6],
      ],
    );
    const created = await db.artist.findFirstOrThrow({ where: { name: act } });
    assert.equal(created.identityState, "UNRESOLVED");
    const publication = await db.catalogPublication.findUniqueOrThrow({
      where: { id: approved.publicationId },
      include: { playlistRefresh: true },
    });
    assert.deepEqual(publication.fields, ["lineup"]);
    assert.partialDeepStrictEqual(publication.evidence, {
      effects: ready.effects,
      intent: ready.intent,
      additions: ready.additions,
      createdArtists: [{ id: created.id, name: act }],
    });
    const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: approved.auditId } });
    assert.partialDeepStrictEqual(audit.metadata, { effects: ready.effects, intent: ready.intent });
    assert.equal(publication.playlistRefresh, null);
    // One alert for each new act, also after the repeated approval above.
    assert.equal(
      await db.ingestionNotificationOutbox.count({ where: { publicationId: publication.id } }),
      2,
    );
    // The followers of the known artist get one alert as well.
    const { id: artistId } = await db.artist.findFirstOrThrow({ where: { name: existing } });
    const artistAlerts = () => db.notificationEvent.count({ where: { artistId } });
    assert.equal(await artistAlerts(), 1);
    assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), source);
    await checkHold?.();
    if (complete) {
      await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
      assert.equal((await scheduledRun(scope, request())()).status, "unchanged");
      assert.deepEqual(await baseline(), after);
      // A later change of the whole bill publishes without an announcement.
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { ticketStatus: "UNKNOWN" },
      });
      await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
      assert.equal((await scheduledRun(scope, request())()).status, "published");
      assert.deepEqual(await baseline(), after);
    }
    if (!first) return;
    // The remaining verified facts no longer wait for the line-up.
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    assert.equal((await scheduledRun(scope, request())()).status, "published");
    const next = await baseline();
    assert.equal(next.status, "PARTIAL");
    assert.deepEqual(next.tickets, {
      ...next.tickets,
      ticketsUrl: link,
      ticketStatus: "AVAILABLE",
    });
    assert.deepEqual(next.lineup, after.lineup);
    assert.equal(await artistAlerts(), 1);
  });
}

test("a refused page roster decision names its cause, and a name conflict shows before it", async (t) => {
  const fixture = await sourceFixture(t);
  const { actorId, scope, where, baseline, edition } = fixture;
  const { binding, recipe, roles, act, link, requestFor } = fullAnnouncementFixture(fixture);
  recipe.verification = recipe.verification.replace(
    "Object.keys(roles).slice(0,5)",
    'Object.keys(roles).filter(field=>field!=="status")',
  );
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketsUrl: link, ticketStatus: "AVAILABLE" },
  });
  const { targetFor } = await reviewCompleteProgram(
    fixture,
    { binding, recipe },
    roles,
    ["manualReview", "publication", "provider", "otherNotifications", "dateMovedNotification"],
    "lineupChanges",
  );
  const request = requestFor(endDate);
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select a source with reviewed line-up changes",
    target: await targetFor({ revision: null, generation: 0 }, request),
  });
  const before = await baseline();
  const { reviewProgramRosterEvent } =
    await import("../lib/ingestion/recipes/program-roster-review.ts");
  const observe = async (decision: string) => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    assert.deepEqual(await scheduledRun(scope, request)(), { status: "reviewPending" });
    const { reviewPinId } = await db.festivalSource.findUniqueOrThrow({ where });
    const queued = await readRecipeImportEvent(databaseOf(db), reviewPinId!);
    assert(queued?.profile === "candidate");
    assert.equal(queued.decision, decision);
    return programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
    );
  };
  // The installed client must accept exactly what the protected service returns.
  const relayed = (event: object, result: { status: string }) => {
    const reply = { status: result.status === "blocked" ? 3 : 0, stdout: JSON.stringify(result) };
    return relayLineupRequest({ operation: "inspectProgramCandidateEvent", event }, () => reply);
  };
  const addArtist = (name: string, slug: string) =>
    db.artist.create({ data: { ...emptyArtist, name, slug } });
  // Different punctuation is another name with the same catalogue address.
  const rivalName = act.replace(" ", " & ");
  const address = act.toLowerCase().replace(" ", "-");

  const early = await addArtist(rivalName, address);
  const held = await observe("completeCandidateHold");
  const inspection = await reviewProgramCandidateHold(databaseOf(db), {
    operation: "inspectProgramCandidateEvent",
    actorId,
    event: held,
  });
  assert.partialDeepStrictEqual(relayed(held, inspection), {
    status: "ready",
    reason: "unresolvedCandidate",
    nameConflictCount: 1,
    nameConflicts: [{ name: act, artists: [{ id: early.id, name: rivalName }] }],
  });
  const separate = await addSeparateArtist(databaseOf(db), {
    name: act,
    separateFrom: [early.slug],
    actorLabel: "operator",
    evidence: link,
  });
  const confirmed = await observe("pageRosterAdditions");
  const offer = await reviewProgramRosterEvent(databaseOf(db), { actorId, event: confirmed });
  assert.equal(offer.status, "ready", JSON.stringify(offer));
  await db.artist.deleteMany({ where: { id: { in: [early.id, separate.id] } } });

  const event = await observe("pageRosterAdditions");
  const ready = await reviewProgramRosterEvent(databaseOf(db), { actorId, event });
  assert(ready.status === "ready", JSON.stringify(ready));
  const approval = { actorId, event, decisionSha256: ready.intent.decisionSha256 };
  const refused = async (cause: object) => {
    for (const command of [{ actorId, event }, approval])
      assert.deepEqual(relayed(event, await reviewProgramRosterEvent(databaseOf(db), command)), {
        status: "blocked",
        ...cause,
      });
    assert.deepEqual(await baseline(), before);
  };
  const late = await addArtist(rivalName, address);
  await refused({
    reason: "artistNameConflict",
    nameConflictCount: 1,
    nameConflicts: [{ name: act, artists: [{ id: late.id, name: rivalName }] }],
  });
  await db.artist.delete({ where: { id: late.id } });

  const published = await addArtist(act.toUpperCase(), address);
  await refused({ reason: "catalogueChanged" });
  await db.artist.delete({ where: { id: published.id } });

  const finalize = (finalLineupFingerprint: string | null) =>
    db.festivalEdition.update({ where: { id: edition.id }, data: { finalLineupFingerprint } });
  await finalize("f".repeat(64));
  await refused({ reason: "unsupportedRosterChange" });
  await finalize(null);

  assert.equal((await reviewProgramRosterEvent(databaseOf(db), approval)).status, "approved");
});

test("the reviewer of a held line-up can correct the stored parser and its verifier", async (t) => {
  const fixture = await sourceFixture(t);
  const { actorId, scope, where, baseline, edition } = fixture;
  const { binding, recipe, roles, act, link, requestFor } = fullAnnouncementFixture(fixture);
  recipe.verification = recipe.verification.replace(
    "Object.keys(roles).slice(0,5)",
    'Object.keys(roles).filter(field=>field!=="status")',
  );
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketsUrl: link, ticketStatus: "AVAILABLE" },
  });
  const before = await baseline();
  const { targetFor } = await reviewCompleteProgram(
    fixture,
    { binding, recipe },
    roles,
    ["manualReview", "publication", "provider", "otherNotifications", "dateMovedNotification"],
    "lineupChanges",
  );
  const request = () => async (url: string) => {
    const response = await requestFor(endDate)()(url);
    return url.endsWith("/artists/")
      ? new Response((await response.text()).replace(act, act + " plays first"), {
          headers: response.headers,
        })
      : response;
  };
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select the original pair",
    target: await targetFor({ revision: null, generation: 0 }, request),
  });
  async function observe() {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    assert.deepEqual(await scheduledRun(scope, request)(), { status: "reviewPending" });
    const { reviewPinId } = await db.festivalSource.findUniqueOrThrow({ where });
    const queued = await readRecipeImportEvent(databaseOf(db), reviewPinId!);
    assert(queued?.profile === "candidate" && queued.decision === "pageRosterAdditions");
    return programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
    );
  }
  const event = await observe();
  const { reviewProgramRevision } =
    await import("../lib/ingestion/recipe-program/revision-event.ts");
  const key = { actorId, event };
  const inspected = await reviewProgramRevision(databaseOf(db), {
    ...key,
    operation: "inspectProgramRevision",
  });
  assert(inspected.status === "readyRevision", JSON.stringify(inspected));
  assert.equal(inspected.program.text, recipe.source);
  assert.equal(inspected.verification?.text, recipe.verification);
  assert.match(inspected.observation.text, /plays first/);
  assert.deepEqual(
    inspected.documents.map(({ role }) => role),
    ["entry", "page-1", "page-2"],
  );

  const split = 'artists.body.split("|")';
  const clean = 'artists.body.replace(" plays first","").split("|")';
  const source = recipe.source.replace(split, clean);
  const verification = recipe.verification.replace("[lead,act]=" + split, "[lead,act]=" + clean);
  assert.notEqual(verification, recipe.verification);
  const command = {
    ...key,
    operation: "applyProgramRevision" as const,
    caseSha256: inspected.caseSha256,
    source,
    verification,
  };
  const refused = async (change: object, reason: string) => {
    const result = await reviewProgramRevision(databaseOf(db), { ...command, ...change });
    assert.equal("reason" in result && result.reason, reason, JSON.stringify(result));
  };
  await assert.rejects(reviewProgramRevision(databaseOf(db), { ...command, actorId: "other" }));
  await refused({ caseSha256: "f".repeat(64) }, "caseChanged");
  await refused({ source: recipe.source, verification: undefined }, "replacementUnchanged");
  await refused(
    { source: recipe.source.replace("[act]", '["Written Act"]') },
    "factsWrittenIntoCode",
  );
  await refused(
    { source: recipe.source.replace("offer.stock}", '"sold_out"}') },
    "admissionClaimUnproven",
  );
  const otherLink = (code: string) => code.replace("offer.link", 'offer.link+"vip/"');
  await refused(
    { source: otherLink(source), verification: otherLink(verification) },
    "factsNotOnPage",
  );
  // The independent check still expects the old reading.
  await refused({ verification: undefined }, "replacementUnproven");
  assert.deepEqual(await baseline(), before);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });

  const applied = await reviewProgramRevision(databaseOf(db), command);
  assert(applied.status === "applied", JSON.stringify(applied));
  assert.match(applied.terminalMessage, /Новая проверка источника запланирована/);
  assert.deepEqual(await reviewProgramRevision(databaseOf(db), command), applied);
  await refused({ source: source + " " }, "revisionAlreadyApplied");
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(await baseline(), before);
  const active = await db.importerRecipeActivation.findUniqueOrThrow({
    where: { sourceId: scope.sourceId },
  });
  assert.equal(active.revision, applied.revision);
  const compared = await compareRecipeDrafts(databaseOf(db), {
    ...scope,
    revisions: { before: applied.revision, after: recipe.revision },
    input: { mode: "retained", captureId: event.captureId },
  });
  assert("decision" in compared);
  assert.deepEqual(compared.difference.facts?.names.lineup, {
    added: [act + " plays first"],
    removed: [act],
    onlyOrder: false,
  });
  assert.equal(compared.decision?.before.status, "review");
  const due = await db.festivalSource.findUniqueOrThrow({ where });
  assert(due.nextRunAt && due.nextRunAt <= new Date());

  // The corrected reading still waits for its own signed decision.
  const next = await observe();
  const { reviewProgramRosterEvent } =
    await import("../lib/ingestion/recipes/program-roster-review.ts");
  const ready = await reviewProgramRosterEvent(databaseOf(db), { actorId, event: next });
  assert(ready.status === "ready", JSON.stringify(ready));
  assert(ready.additions.some(({ artists }) => artists.some(({ name }) => name === act)));
  assert.deepEqual(await baseline(), before);
});

test("a revision can serve a rebuilt page that no longer matches the healthy capture", async (t) => {
  const fixture = await sourceFixture(t);
  const { actorId, scope, where, baseline } = fixture;
  const { binding, recipe, roles, act, requestFor } = fullAnnouncementFixture(fixture);
  const once = 'if(artists.body.split("|").length!==3) throw new Error("Rebuilt page");\n';
  recipe.source = recipe.source.replace("    const facts=", once + "    const facts=");
  recipe.verification = recipe.verification.replace(
    "Object.keys(roles).slice(0,5)",
    'Object.keys(roles).filter(field=>field!=="status")',
  );
  const { targetFor } = await reviewCompleteProgram(
    fixture,
    { binding, recipe },
    roles,
    ["manualReview", "publication", "provider", "otherNotifications", "dateMovedNotification"],
    "lineupChanges",
  );
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select the original pair",
    target: await targetFor({ revision: null, generation: 0 }, requestFor(endDate)),
  });
  const before = await baseline();
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  const claim = await claimRecipeSourceLease(databaseOf(db), {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(claim);
  const rebuilt = requestFor(endDate, true);
  const run = { trigger: "SCHEDULE" as const, sourceCommit: "a".repeat(40) };
  assert.deepEqual(await executeDueRecipe(databaseOf(db), claim, run, rebuilt), {
    status: "failed",
    reason: "parser_error",
  });
  const queued = await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId);
  assert(queued?.profile === "program-repair");
  const event = programRepairEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  const { reviewProgramRevision } =
    await import("../lib/ingestion/recipe-program/revision-event.ts");
  const key = { actorId, event };
  const inspected = await reviewProgramRevision(databaseOf(db), {
    ...key,
    operation: "inspectProgramRevision",
  });
  assert(inspected.status === "readyRevision", JSON.stringify(inspected));
  // The corrected parser reads the rebuilt page only.
  const cards = '[...new Set(artists.body.split("|"))]';
  const applied = await reviewProgramRevision(databaseOf(db), {
    ...key,
    operation: "applyProgramRevision",
    caseSha256: inspected.caseSha256,
    source: recipe.source
      .replace("length!==3", "length!==4")
      .replaceAll('=artists.body.split("|")', "=" + cards),
  });
  assert(applied.status === "applied", JSON.stringify(applied));
  assert.deepEqual(await baseline(), before);
  const source = await db.festivalSource.findUniqueOrThrow({ where });
  assert(source.nextRunAt && source.nextRunAt <= new Date());
  assert.equal(source.consecutiveFailures, 1);
  assert.deepEqual(await scheduledRun(scope, rebuilt)(), { status: "reviewPending" });
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where })).consecutiveFailures, 0);
  assert.equal(await db.artist.count({ where: { name: act } }), 0);
});

/** A source whose selected programs cannot read a sold-out pass beside day tickets. */
async function soldOutPassFixture(t: TestContext) {
  const fixture = await sourceFixture(t);
  const { origin, scope, slug, baseline } = fixture;
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "pages",
    revision: 1,
    origin,
    entryPath: "/",
    documentPaths: ["/"],
    editionYear: 2027,
    pageSequence: {
      maxPages: 2,
      routes: [{ path: "/tickets", format: "html" }],
      discovery: `function parse({documents}) {
      return {next:documents.length===1?[{parent:0,path:"/tickets"}]:[]};
    }`,
    },
  });
  const ticketWarning = "Ordinary ticket status unclear";
  function pair(revision: number) {
    const parser = `function parse({documents:[entry,shop],editionYear}){
    const $=cheerio.load(shop.body), pass=$("article.pass").text(), day=$("article.day").text();
    const stock=pass==="Full pass available"?"available":pass==="Full pass low"?"low":
      ${revision === 1 ? "" : 'pass==="Full pass sold out" && day==="Day tickets on sale"?"day_tickets_only":'}
      undefined;
    const facts={startDate:entry.body,...(stock && {ticketsUrl:shop.url,ticketStatus:stock})};
    return {candidate:{schemaVersion:1,festivalSlug:${JSON.stringify(slug)},
      sourceUrl:entry.url,fetchedAt:entry.observedAt,
      observedEditionYears:[editionYear],...facts,warnings:stock?[]:["${ticketWarning}"],
      evidence:Object.keys(facts).map(field=>{
        const doc=field==="startDate"?entry:shop;
        return {field,sourceUrl:doc.url,observedAt:doc.observedAt};
      })}};
  }`;
    const verification = `function parse({documents,editionYear}){
    const [entry,tickets]=documents, $=cheerio.load(tickets.body);
    if(!entry.body.startsWith(editionYear+"-") || $("h1").text()!=="Tickets "+editionYear)return {status:"withheld"};
    const pass=$(".pass").text(), excerpt=$("article").toArray().map(node=>$(node).text()).join(", ");
    const value=${revision === 1 ? "" : 'excerpt==="Full pass sold out, Day tickets on sale"?"day_tickets_only":'}
      ({"Full pass available":"available","Full pass low":"low"})[pass];
    return {status:"confirmed",editionYear,requiredFields:["startDate"],
      warnings:value?[]:["${ticketWarning}"],...(value && {ordinaryAdmission:true}),
      documents:documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
      claims:[{field:"startDate",role:"entry",value:entry.body,excerpt:entry.body},
        ...(value?[{field:"ticketsUrl",role:tickets.stepId,value:tickets.url,excerpt:$("h1").text()},
        {field:"ticketStatus",role:tickets.stepId,value,excerpt}]:[])]};
  }`;
    const recipe = {
      version: 2,
      recipeId: "tickets",
      revision,
      engine: RECIPE_PROGRAM_ENGINE,
      source: parser,
      verification,
    };
    return { binding, recipe };
  }

  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { ticketStatus: "LOW", ticketsUrl: origin + "/tickets" },
  });
  const before = await baseline();
  const roles = { startDate: "entry", ticketsUrl: "page-1", ticketStatus: "page-1" };
  const effects = ["manualReview", "publication", "dateMovedNotification", "otherNotifications"];
  const { targetFor } = await reviewCompleteProgram(fixture, pair(1), roles, effects);
  const request = (stock: string) => () => async (url: string) =>
    new Response(
      url === origin + "/tickets"
        ? '<h1>Tickets 2027</h1><article class="pass">Full pass ' +
            stock +
            '</article><article class="day">Day tickets on sale</article>'
        : startDate,
      { headers: { "content-type": "text/html" } },
    );
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration: 0,
    reason: "Select previous admission reader",
    target: await targetFor({ revision: null, generation: 0 }, request("low")),
  });
  return { ...fixture, binding, pair, effects, request, before };
}

test("a separately reviewed pass correction does not publish the held observation", async (t) => {
  const { source, scope, slug, where, baseline, actorId, binding, pair, effects, request, before } =
    await soldOutPassFixture(t);
  await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
  assert.deepEqual(await scheduledRun(scope, request("sold out"))(), { status: "reviewPending" });
  const { reviewPinId } = await db.festivalSource.findUniqueOrThrow({ where });
  const queued = await readRecipeImportEvent(databaseOf(db), reviewPinId!);
  assert(queued?.profile === "candidate" && queued.decision === "completeCandidateHold");
  const event = programCandidateReviewEvent.parse(
    (await prepareRecipeImportEvent(databaseOf(db), queued)).event,
  );
  const { reviewProgramRevision } =
    await import("../lib/ingestion/recipe-program/revision-event.ts");
  const inspected = await reviewProgramRevision(databaseOf(db), {
    operation: "inspectProgramRevision",
    actorId,
    event,
  });
  assert(inspected.status === "readyRevision");
  const { recipe } = pair(2);
  const apply = () =>
    reviewProgramRevision(databaseOf(db), {
      operation: "applyProgramRevision",
      actorId,
      event,
      caseSha256: inspected.caseSha256,
      source: recipe.source,
      verification: recipe.verification,
    });
  const blocked = {
    status: "blocked",
    reason: "admissionClaimUnproven",
    detail: "revision 2 is registered for replaceRecipe",
  };
  assert.deepEqual(await apply(), blocked);
  const reviewer = await db.user.create({ data: { email: slug + "@example.test", role: "ADMIN" } });
  t.after(async () => {
    await db.user.update({ where: { id: reviewer.id }, data: { role: "USER" } });
  });
  const draft = validateStoredRecipeDraft(binding, recipe, 2);
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    2,
    draft,
  );
  const review = {
    version: 1,
    sourceSha256,
    pairSha256,
    verificationSha256,
    legacyCommitSha: "1".repeat(40),
    inventoryEvidenceSha256: "2".repeat(64),
    transport: "composedDocuments",
    fields: ["startDate", "ordinaryAdmission"],
    effects,
  };
  const record = (id: string, changes: Partial<typeof review> = {}) =>
    recordRecipeSourceAuthority(databaseOf(db), {
      sourceId: source.id,
      actorId: id,
      revision: 2,
      review: { ...review, ...changes },
    });
  await record(reviewer.id, { effects: ["manualReview"] });
  assert.deepEqual(await apply(), blocked);
  const own = await record(actorId);
  assert.deepEqual(await record(actorId), own);
  assert.deepEqual(await apply(), blocked);
  assert.deepEqual(await baseline(), before);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  const independent = await record(reviewer.id);
  assert.notDeepEqual(independent, own);
  const applied = await apply();
  assert(applied.status === "applied", JSON.stringify(applied));
  assert.equal(applied.revision, 2);
  assert.equal(applied.generation, 2);
  // The active selection keeps the review that it is bound to.
  assert.deepEqual(await record(actorId), independent);
  assert.deepEqual(await apply(), applied);
  assert.deepEqual(await baseline(), before);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
});

test("the operator decides a registered recipe on the live pages of its source", async (t) => {
  const { scope, where, baseline, actorId, binding, pair, request, before } =
    await soldOutPassFixture(t);
  const { sourceId } = scope;
  const { replaceRecipeInput, replaceSourceRecipe } =
    await import("../lib/ingestion/recipe-program/source-replacement.ts");
  const { recipe } = pair(2);
  const register = (revision: number, change: Partial<typeof recipe> = {}) =>
    registerRecipeDraft(databaseOf(db), { ...scope, draftRevision: revision }, binding, {
      ...recipe,
      revision,
      ...change,
    });
  const replace = (revision: number, decisionSha256?: string, stock = "sold out") =>
    replaceSourceRecipe(
      databaseOf(db),
      replaceRecipeInput.parse({
        operation: "replaceRecipe",
        sourceId,
        revision,
        reason: "Read a sold-out pass beside day tickets",
        ...(decisionSha256 && { decisionSha256 }),
      }),
      actorId,
      request(stock),
    );
  const verification = recipe.verification.replace('?"day_tickets_only"', '?"sold_out"');
  await register(2, { verification });
  await register(3, { verification: recipe.verification.replace("!==", "===") });
  await register(4);
  const unproven = { status: "blocked", reason: "replacementUnproven" };
  assert.partialDeepStrictEqual(await replace(2), {
    ...unproven,
    detail: "The verifier reads another value for: ticketStatus.",
  });
  assert.partialDeepStrictEqual(await replace(3), {
    ...unproven,
    detail: "The verifier withholds its confirmation of these pages. Correct the verifier as well.",
  });

  const ready = await replace(4);
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.equal(ready.previousRevision, 1);
  assert.equal(ready.facts.ticketStatus, "day_tickets_only");
  assert.deepEqual(ready.factsNotOnPage, []);
  // Nothing is written before the decision, and a decision covers only the inspected facts.
  const active = () => db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId } });
  assert.equal((await active()).generation, 1);
  assert.partialDeepStrictEqual(await replace(4, ready.decisionSha256, "available"), {
    status: "blocked",
    reason: "decisionChanged",
  });
  await assert.rejects(
    replaceSourceRecipe(
      databaseOf(db),
      { operation: "replaceRecipe", sourceId, revision: 4, reason: "Other" },
      "other",
      request("sold out"),
    ),
  );

  const applied = await replace(4, ready.decisionSha256);
  assert.partialDeepStrictEqual(applied, {
    status: "applied",
    revision: 4,
    generation: 2,
    firstCheckScheduled: true,
  });
  assert.deepEqual(await replace(4, ready.decisionSha256), applied);
  assert.partialDeepStrictEqual(await replace(4), { reason: "replacementUnchanged" });
  assert.equal((await active()).revision, 4);
  assert.deepEqual(await baseline(), before);
  const source = await db.festivalSource.findUniqueOrThrow({ where });
  assert(source.nextRunAt && source.nextRunAt <= new Date());

  // Stopped checks keep the scope of the recipe that ran last.
  await changeRecipeActivation(databaseOf(db), {
    sourceId,
    actorId,
    expectedGeneration: 2,
    reason: "Stop the checks",
    target: null,
  });
  await register(5, { source: recipe.source + "\n" });
  assert.partialDeepStrictEqual(await replace(5), { status: "ready", previousRevision: 4 });
});

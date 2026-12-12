import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  readActiveStoredRecipe,
} from "../lib/ingestion/recipes/activation.ts";
import {
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  registerRecipeDraft,
  recordRecipeSourceAuthority,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { programCandidateReviewEvent } from "../lib/ingestion/recipes/import-event.ts";
import { reviewProgramCandidateHold } from "../lib/ingestion/recipes/program-candidate-hold.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { MAX_DECLARED_DOCUMENT_BYTES, recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

async function exerciseRequiredHtml(t: TestContext, perDocument: boolean, complete = false) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "native-required-" + randomUUID();
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/";
  const ticketsUrl = origin + "/tickets";
  const seller = origin + "/seller";
  const purchaseUrl = complete ? seller : ticketsUrl;
  const completeCandidate = complete ? { requiredFields: ["startDate", "endDate"] } : undefined;
  const now = new Date();
  const startDate = "2027-06-04";
  const endDate = "2027-06-05";
  const headliners = ["Top " + slug];
  const lineup = ["Support " + slug];
  const fields = ["startDate", "endDate", "headliners", "lineup", "ticketsUrl", "ticketStatus"];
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
      ticketStatus: "AVAILABLE",
      ticketsUrl: purchaseUrl,
      sourceUpdatedAt: now,
    },
  });
  for (const [billing, name] of [
    ["HEADLINER", headliners[0]],
    ["LINEUP", lineup[0]],
  ] as const) {
    const artist = await db.artist.create({
      data: {
        slug: name.replaceAll(" ", "-"),
        name,
        aliases: [],
        identityState: "UNRESOLVED",
        genres: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    await db.lineupEntry.create({
      data: { editionId: edition.id, artistId: artist.id, billing, position: 0 },
    });
  }
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear: 2027,
      url,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      nextRunAt: new Date(now.getTime() + 60_000),
      enabled: true,
      configurationBackfilledAt: now,
    },
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: OPERATOR_ID };
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { email: OPERATOR_EMAIL, role: "ADMIN" },
  });
  t.after(() =>
    db.$transaction(async (tx) => {
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.festivalSource.update({ where: { id: source.id }, data: { enabled: false } });
    }),
  );
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "required-html",
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath: "/",
    documentPaths: ["/", "/tickets"],
    linkedHtml: {
      children: [
        {
          kind: "requiredDocument",
          role: "admission",
          targetPath: "/tickets",
          maxBytes: MAX_DECLARED_DOCUMENT_BYTES,
        },
      ],
    },
  });
  const entry = `<head><title>Fixture | 4 - 5 Juni 2027 | Venue</title>
    <link rel="canonical" href="${url}"></head><main>
    <article><h3>Friday, 4. Juni</h3><div aria-label="Top">
    <a href="/bands/first"><span>${headliners[0]}</span></a></div></article>
    <article><h3>Saturday, 5. Juni</h3><div aria-label="Support">
    <a href="/bands/second"><span>${lineup[0]}</span></a></div></article></main>`;
  const duration = "Pass valid on both days, June 4 and 5, 2027.";
  const admission = (warning = false) => {
    const control = warning ? "<p>Sold out</p>" : `<a href="${seller}">Buy now</a>`;
    const body = `<head><title>Fixture | June 4–5, 2027 | Venue</title>
      <link rel="canonical" href="${ticketsUrl}"></head><main><h1>Tickets</h1>
      <section><h2>Ordinary admission</h2><article><h3>Full pass</h3>
      <p class="duration">${duration}</p><div class="checkout">${control}</div>
      </article></section></main>`;
    return (
      body + "<!--" + " ".repeat(MAX_DECLARED_DOCUMENT_BYTES - Buffer.byteLength(body) - 7) + "-->"
    );
  };
  const documentRoles = {
    startDate: "entry",
    endDate: "entry",
    headliners: "entry",
    lineup: "entry",
    ticketsUrl: "admission",
    ticketStatus: "admission",
  };
  const verification = `function parse(input) {
    const [entry,tickets] = input.documents;
    if (!entry.body.includes("4 - 5 Juni 2027") || !tickets.body.includes("June 4–5, 2027"))
      return {status:"withheld"};
    const facts = ${JSON.stringify({ startDate, endDate, headliners, lineup })};
    if (tickets.body.includes("Buy now"))
      Object.assign(facts, {ticketsUrl:${JSON.stringify(purchaseUrl)}, ticketStatus:"available"});
    const roles = ${JSON.stringify(documentRoles)};
    return {
      status:"confirmed", editionYear:input.editionYear,
      ...(${complete} && {
        requiredFields:["startDate","endDate"],
        warnings:facts.ticketStatus?[]:["Ordinary admission needs review"],
        ...(facts.ticketStatus && tickets.body.includes("Ordinary admission") && {ordinaryAdmission:true}),
      }),
      documents:input.documents.map(({stepId,url,observedAt})=>({role:stepId,url,observedAt})),
      claims:Object.entries(facts).map(([field,value])=>({field,value,role:roles[field],excerpt:String(value)})),
    };
  }`;
  const perDocumentVerification = `function parse(input) {
    const [document] = input.documents;
    if (input.documents.length !== 1) return {status:"withheld"};
    const isEntry = document.stepId === "entry";
    if (!document.body.includes(isEntry ? "4 - 5 Juni 2027" : "June 4–5, 2027"))
      return {status:"withheld"};
    const facts = isEntry
      ? ${JSON.stringify({ startDate, endDate, headliners, lineup })}
      : document.body.includes("Buy now") ? {ticketsUrl:document.url,ticketStatus:"available"} : {};
    return {
      status:"confirmed", editionYear:input.editionYear,
      documents:[{role:document.stepId,url:document.url,observedAt:document.observedAt}],
      interval:Object.keys(facts).length ? ${JSON.stringify({ startDate, endDate })} : null,
      claims:Object.entries(facts).map(([field,value])=>({field,value,role:document.stepId,excerpt:String(value)})),
    };
  }`;
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    verification: perDocument ? perDocumentVerification : verification,
    ...(perDocument && { verificationExecution: "perDocument" }),
    source: `function parse(input) {
      const [entry,tickets] = input.documents;
      const warning = tickets.body.includes("Sold out");
      const facts = ${JSON.stringify({ startDate, endDate, headliners, lineup })};
      if (!warning) Object.assign(facts, {ticketsUrl:${JSON.stringify(purchaseUrl)}, ticketStatus:"available"});
      return {candidate:{
        schemaVersion:1, festivalSlug:${JSON.stringify(slug)}, sourceUrl:entry.url, fetchedAt:entry.observedAt,
        ...facts, observedEditionYears:[2027], warnings:warning?["Ordinary admission needs review"]:[],
        ...(!warning && {ticketSupplement:{sourceUrl:entry.url,ticketUrl:tickets.url,editionYear:2027}}),
        evidence:Object.keys(facts).map(field=>({
          field,sourceUrl:field.startsWith("ticket")?tickets.url:entry.url,observedAt:entry.observedAt,
        })),
      }};
    }`,
  };
  const stored = await registerRecipeDraft(db, scope, binding, recipe);
  assert("auditId" in stored);
  const { sourceSha256, pairSha256, verificationSha256 } = recipeSourceAuthorityKey(
    source,
    1,
    validateStoredRecipeDraft(binding, recipe, 1),
  );
  const approved = await recordRecipeSourceAuthority(db, {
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
      fields: ["startDate", "endDate", "headliners", "lineup", "ordinaryAdmission"],
      effects: [
        "publication",
        "dateMovedNotification",
        "provider",
        "otherNotifications",
        "manualReview",
      ],
    },
  });
  const captures: Capture[] = [entry, admission()].map((body, index) => ({
    url: index === 0 ? url : ticketsUrl,
    format: "html",
    body,
    observedAt: new Date(now.getTime() - 3_000 + index * 1_000).toISOString(),
  }));
  const acquisition: CaptureAcquisition[] = captures.map(({ url }) => ({
    requestedUrl: url,
    finalUrl: url,
    redirects: [],
    status: 200,
    contentType: "text/html",
  }));
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();
  const baseline = () => readRecipeCatalogueContext(db, edition.id, 4);
  const before = await baseline();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const output = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
  assert.equal(output.status, "parsed");
  assert("value" in output);
  const evidence = programSelectionEvidence.parse({
    version: 1,
    profile: "candidate",
    registrationAuditId: stored.auditId,
    authorityAuditId: approved.id,
    allowedFields: fields,
    evidenceAuthority: {
      storedVerification: { sha256: verificationSha256, documentRoles, completeCandidate },
    },
    acquisition,
    expiresAt,
    programSha256: sealed.manifest.programSha256,
    manifestSha256: sealed.sha256,
    baselineSha256: migrationDigest(before),
    outputSha256: migrationDigest(output.value),
  });
  const select = {
    ...scope,
    expectedGeneration: 0,
    reason: "Verify exact required HTML documents",
    target: { revision: 1, captures, programEvidence: evidence },
  };
  const rejected = async (sha256: string, ticketRole: string) => {
    await assert.rejects(
      changeRecipeActivation(db, {
        ...select,
        target: {
          ...select.target,
          programEvidence: programSelectionEvidence.parse({
            ...evidence,
            evidenceAuthority: {
              storedVerification: {
                sha256,
                completeCandidate,
                documentRoles: { ...documentRoles, ticketStatus: ticketRole },
              },
            },
          }),
        },
      }),
      complete && ticketRole === "entry"
        ? /Invalid captured document/u
        : /verification|scope|registration or source did not match/iu,
    );
    assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
  };
  assert(verificationSha256);
  await rejected(verificationSha256, "entry");
  await rejected("f".repeat(64), documentRoles.ticketStatus);
  if (complete) {
    // The parser still sees a purchase link. The independent verifier no longer finds admission.
    const ancillary = [
      captures[0],
      { ...captures[1], body: captures[1].body.replace("Ordinary admission", "Parking") },
    ];
    const other = prepareProgramCaptureSet(binding, recipe, ancillary, expiresAt, acquisition);
    await assert.rejects(
      changeRecipeActivation(db, {
        ...select,
        target: {
          ...select.target,
          captures: ancillary,
          programEvidence: { ...evidence, manifestSha256: other.sha256 },
        },
      }),
      /programCandidateEvidenceUnproven/u,
    );
    assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
    assert.deepEqual(await baseline(), before);
  }

  await changeRecipeActivation(db, select);
  const active = await readActiveStoredRecipe(db, source.id, "preview");
  assert(active && active.kind === "program");
  const receipt = await findRecipeActivationReceipt(db, select);
  assert.equal(receipt?.sourceId, active.sourceId);
  assert.equal(receipt?.revision, active.revision);
  assert.equal(receipt?.generation, active.generation);
  const afterSelection = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
  assert.deepEqual(afterSelection.nextRunAt, source.nextRunAt);
  const control = await db.importerRecipeCaptureRun.findFirstOrThrow({
    where: { sourceId: source.id, pinId: null },
    include: { bodies: true },
  });
  assert.equal(control.bodies.length, 2);
  assert.equal(
    control.bodies.find(({ position }) => position === 1)?.body.byteLength,
    MAX_DECLARED_DOCUMENT_BYTES,
  );
  await assert.rejects(
    db.importerRecipeCaptureBody.create({
      data: { runId: control.id, position: 2, body: Buffer.from("extra") },
    }),
  );

  const run = async (warning = false) => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert.equal(claim?.catalogueContext?.version, 4);
    assert(claim);
    const fetched: string[] = [];
    const result = await executeDueRecipe(
      db,
      claim,
      { sourceCommit: "a".repeat(40), trigger: "SCHEDULE" },
      () => async (target) => {
        fetched.push(target);
        return new Response(target === url ? entry : admission(warning), {
          headers: { "content-type": "text/html" },
        });
      },
    );
    assert.deepEqual(fetched, [url, ticketsUrl]);
    const stored = await db.importerRecipeCaptureRun.findFirstOrThrow({
      where: { pinId: claim.pin.attemptId },
      include: { stagedAttempt: true, bodies: true },
    });
    const manifest = readSealedRecipeManifest(stored.manifest, stored.manifestSha256);
    assert.equal(manifest?.documents[1].bytes, MAX_DECLARED_DOCUMENT_BYTES);
    assert.equal(manifest?.documents[1].sha256, sha256Text(admission(warning)));
    assert.equal(stored.bodies.length, 3);
    const completed = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
    assert(completed.nextRunAt && completed.lastSuccessAt);
    assert.equal(completed.nextRunAt.getTime() - completed.lastSuccessAt.getTime(), 86_400_000);
    return { result, stored, attemptId: claim.pin.attemptId };
  };
  const quiet = await run();
  assert.deepEqual(quiet.result, { status: "unchanged" });
  assert.equal(quiet.stored.stagedAttempt?.status, "UNCHANGED");
  assert.deepEqual(await baseline(), before);

  const warning = await run(true);
  assert.deepEqual(warning.result, { status: "reviewPending" });
  assert.equal(warning.stored.stagedAttempt?.status, "REVIEW");
  const key = "import-candidate-admission-warning-v1-recipe-" + warning.attemptId;
  await db.operationalState.update({ where: { key }, data: { updatedAt: new Date(0) } });
  const events: unknown[] = [];
  assert.deepEqual(
    await drainImportEvents(
      db,
      async (event) => {
        events.push(event);
      },
      1,
    ),
    { delivered: 1, failed: 0 },
  );
  const event = programCandidateReviewEvent.parse(events[0]);
  assert.equal(event.decision, "admissionWarningHold");
  const ready = await reviewProgramCandidateHold(db, {
    operation: "inspectProgramCandidateEvent",
    actorId: OPERATOR_ID,
    event,
  });
  assert.equal(ready.status, "ready");
  assert("decisionSha256" in ready);
  const command = {
    operation: "holdProgramCandidateEvent" as const,
    actorId: OPERATOR_ID,
    event,
    decisionSha256: ready.decisionSha256,
  };
  const held = await reviewProgramCandidateHold(db, command);
  assert.equal(held.reason, "ordinaryAdmissionUnproven");
  assert.deepEqual(await reviewProgramCandidateHold(db, command), held);
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
  assert.deepEqual(await baseline(), before);

  // Model an independent change in the disposable catalogue before the next ordinary observation.
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketStatus: "SOLD_OUT", ticketsUrl },
  });
  const stock = await run();
  assert.equal(stock.result.status, "published");
  assert("publicationId" in stock.result);
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: stock.result.publicationId },
    include: { playlistRefresh: true },
  });
  assert.deepEqual(
    publication.fields.toSorted(),
    complete ? ["ticketStatus", "ticketsUrl"] : ["ticketStatus"],
  );
  assert.equal(publication.playlistRefresh, null);
  if (complete) {
    const updated = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
    assert.equal(updated.ticketsUrl, seller);
    assert.equal(updated.ticketStatus, "AVAILABLE");
    const manifest = readSealedRecipeManifest(stock.stored.manifest, stock.stored.manifestSha256);
    const saved = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: stock.stored.stagedAttempt!.id },
      include: { evidence: true },
    });
    for (const field of ["ticketStatus", "ticketsUrl"]) {
      const observed = saved.evidence.find((item) => item.field === field);
      assert.equal(observed?.sourceUrl, ticketsUrl);
      assert.equal(observed?.observedAt.toISOString(), manifest?.documents[1].observedAt);
      assert.equal(observed?.contentHash, manifest?.documents[1].sha256);
      assert.equal(observed?.observedValue, field === "ticketsUrl" ? seller : "available");
    }
    assert.deepEqual((await run()).result, { status: "unchanged" });
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
  }
}

test("required HTML is sealed on selection and ordinary execution at the declared cap", (t) =>
  exerciseRequiredHtml(t, false));
test("per-document proof preserves required HTML selection, ordinary work and warning hold", (t) =>
  exerciseRequiredHtml(t, true));
test("complete pair publishes the verified destination and retains the actual stock page proof", (t) =>
  exerciseRequiredHtml(t, false, true));

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { reviewProgramRepairEvent } from "../lib/ingestion/recipe-program/repair-event.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runnerForBinding } from "../lib/ingestion/recipe-program/runner.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
} from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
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
import {
  programCandidateReviewEvent,
  programRepairEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewProgramCandidateHold } from "../lib/ingestion/recipes/program-candidate-hold.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { programSelectionEvidence } from "../lib/ingestion/recipes/program-selection.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareProgramCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { inspectProgramShadow } from "../lib/ingestion/recipes/shadow.ts";
import { createPostgresRecipeOriginBudget } from "../lib/ingestion/recipes/postgres-origin-budget.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

async function exerciseRequiredHtml(
  t: TestContext,
  perDocument: boolean,
  complete = false,
  feedType?: "json" | "js",
) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  const slug = "native-required-" + randomUUID();
  const origin = "https://" + slug + ".example.test";
  const url = origin + "/";
  const supplement = !!feedType;
  const childDeclaration = perDocument ? 2_097_152 : 1_048_576;
  const feed = feedType === "js" ? "/data.js" : "/data?id=27";
  const ticketsUrl = supplement ? "https://inventory.example.test" + feed : origin + "/tickets";
  const seller = supplement ? "https://checkout.example.test/buy" : origin + "/seller";
  const listUrl = origin + "/performers";
  const purchaseUrl = complete ? seller : ticketsUrl;
  const navigation = complete && !supplement;
  const completeCandidate = complete
    ? {
        requiredFields: ["startDate", "endDate"],
        ...(navigation && { navigationFromEntry: true }),
      }
    : undefined;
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
    ...(supplement
      ? {
          documentPaths: ["/"],
          ticketSupplement: {
            role: "admission",
            format: "json",
            url: ticketsUrl,
            purchaseUrl,
            primary: { role: "artists", targetPath: "/performers" },
          },
        }
      : {
          documentPaths: ["/", "/tickets"],
          linkedHtml: {
            children: [
              {
                kind: "requiredDocument",
                role: "admission",
                targetPath: "/tickets",
                maxBytes: childDeclaration,
              },
            ],
          },
        }),
  });
  const entry = `<head><title>Fixture | 4 - 5 Juni 2027 | Venue</title>
    <link rel="canonical" href="${url}"></head><nav><a href="/tickets">Tickets</a></nav><main>
    <article><h3>Friday, 4. Juni</h3><div aria-label="Top">
    <a href="/bands/first"><span>${headliners[0]}</span></a></div></article>
    <article><h3>Saturday, 5. Juni</h3><div aria-label="Support">
    <a href="/bands/second"><span>${lineup[0]}</span></a></div></article></main>`;
  const duration = "Pass valid on both days, June 4 and 5, 2027.";
  const admission = (warning = false, moved = false, size: number = childDeclaration) => {
    if (supplement)
      return JSON.stringify({
        title: "Ordinary admission June 4–5, 2027",
        [moved ? "action" : "control"]: warning ? "Sold out" : "Buy now",
      });
    const control = warning
      ? `<p>${moved ? "Sales open soon" : "Sold out"}</p>`
      : `<a href="${seller}">Buy now</a>`;
    const body = `<head><title>Fixture | June 4–5, 2027 | Venue</title>
      <link rel="canonical" href="${ticketsUrl}"></head><main><h1>Tickets</h1>
      <section><h2>Ordinary admission</h2><article><h3>Full pass</h3>
      <p class="duration">${duration}</p><div class="checkout">${control}</div>
      </article></section></main>`;
    return body + "<!--" + " ".repeat(size - Buffer.byteLength(body) - 7) + "-->";
  };
  const documentRoles = {
    startDate: "entry",
    endDate: "entry",
    headliners: "entry",
    lineup: supplement ? "artists" : "entry",
    ticketsUrl: "admission",
    ticketStatus: "admission",
  };
  const verification = `function parse(input) {
    const entry = input.documents[0], tickets = input.documents.at(-1);
    if (${supplement} && !input.documents[1].body.includes(${JSON.stringify(lineup[0])})) return {status:"withheld"};
    if (!entry.body.includes("4 - 5 Juni 2027") || !tickets.body.includes("June 4–5, 2027"))
      return {status:"withheld"};
    const facts = ${JSON.stringify({ startDate, endDate, headliners, lineup })};
    if (tickets.body.includes("Buy now"))
      Object.assign(facts, {ticketsUrl:${JSON.stringify(purchaseUrl)}, ticketStatus:"available"});
    const roles = ${JSON.stringify(documentRoles)};
    if (${navigation} && tickets.body.includes("Sales open soon") && entry.body.includes('href="/tickets"')) {
      facts.ticketsUrl = tickets.url;
      roles.ticketsUrl = "entry";
    }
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
      const entry = input.documents[0], tickets = input.documents.at(-1);
      if (${supplement} && !JSON.parse(tickets.body).control) return {candidate:{}};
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
  const urls = supplement ? [url, listUrl, ticketsUrl] : [url, ticketsUrl];
  const captures: Capture[] = urls.map((target, index) => ({
    url: target,
    format: supplement && target === ticketsUrl ? "json" : "html",
    body:
      target === url ? entry : target === listUrl ? "<main>" + lineup[0] + "</main>" : admission(),
    observedAt: new Date(now.getTime() - 3_000 + index * 1_000).toISOString(),
  }));
  const acquisition: CaptureAcquisition[] = captures.map(({ url, format }) => ({
    requestedUrl: url,
    finalUrl: url,
    redirects: [],
    status: 200,
    contentType:
      format === "html" ? "text/html" : feedType === "js" ? "text/javascript" : "application/json",
  }));
  const expiresAt = new Date(now.getTime() + 60_000).toISOString();
  const baseline = () => readRecipeCatalogueContext(db, edition.id, 4);
  const before = await baseline();
  const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
  const output = await runnerForBinding(binding)(
    recipe.source,
    programCaptureInput(binding, captures),
  );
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
    baselineSha256: jsonDigest(before),
    outputSha256: jsonDigest(output.value),
  });
  const select = {
    ...scope,
    expectedGeneration: 0,
    reason: "Verify exact required HTML documents",
    target: { revision: 1, captures, programEvidence: evidence },
  };
  if (supplement) {
    const pins = {
      sourceId: source.id,
      editionId: edition.id,
      registrationAuditId: stored.auditId,
      programSha256: sealed.manifest.programSha256,
      sourceSha256,
      pairSha256,
      revision: 1,
      selection: { generation: 0, revision: null },
    };
    const documents = {
      profile: "candidate",
      allowedFields: fields,
      evidenceAuthority: {
        storedVerification: { sha256: verificationSha256, documentRoles, completeCandidate },
      },
      authorityAuditId: approved.id,
    };
    const seen: string[] = [];
    const shadow = (scope?: unknown) =>
      inspectProgramShadow(db, OPERATOR_ID, { ...pins, scope }, () => async (target) => {
        seen.push(target);
        const index = urls.indexOf(target);
        return new Response(captures[index].body, {
          headers: { "content-type": acquisition[index].contentType! },
        });
      });
    await assert.rejects(shadow(), /direct program/);
    await assert.rejects(shadow({ ...documents, authorityAuditId: "stale" }), /approval/);
    await assert.rejects(shadow({ ...documents, allowedFields: fields.slice(0, -1) }));
    assert.deepEqual(seen, []);
    const lease = await createPostgresRecipeOriginBudget(db)(new URL(ticketsUrl).origin);
    assert("finish" in lease);
    try {
      const paused = await shadow(documents);
      assert.deepEqual(paused, {
        status: "unavailable",
        failures: [{ stepId: "admission", reason: "originBusy" }],
      });
      assert.deepEqual(seen.splice(0), [url, listUrl]);
    } finally {
      await lease.finish(undefined);
    }
    const compared = await shadow(documents);
    assert(compared.status === "captured");
    assert.deepEqual(seen, urls);
    assert.deepEqual(compared.acquisition, acquisition);
    assert.deepEqual(
      compared.captures.map(({ body }) => body),
      captures.map(({ body }) => body),
    );
    assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
    assert.deepEqual(await baseline(), before);
  }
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
  if (!supplement) await rejected(verificationSha256, "entry");
  await rejected("f".repeat(64), documentRoles.ticketStatus);
  if (complete) {
    // The parser still sees a purchase link. The independent verifier no longer finds admission.
    const ancillary = captures.map((capture) => ({
      ...capture,
      body: capture.body.replace("Ordinary admission", "Parking"),
    }));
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
  assert(active);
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
  assert.equal(control.bodies.length, urls.length);
  assert.equal(
    control.bodies.find(({ position }) => position === urls.length - 1)?.body.byteLength,
    Buffer.byteLength(admission()),
  );
  await assert.rejects(
    db.importerRecipeCaptureBody.create({
      data: { runId: control.id, position: supplement ? 4 : 2, body: Buffer.from("extra") },
    }),
  );

  const run = async (warning = false, moved = false, notice = "") => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert.equal(claim?.catalogueContext?.version, 4);
    assert(claim);
    // A worker can outgrow its original control without replacing the selected pair.
    const liveAdmission = admission(
      warning,
      moved,
      warning || moved || notice ? 2_097_153 : 10_485_760,
    ).replace("</main>", `${notice}</main>`);
    const fetched: string[] = [];
    const result = await executeDueRecipe(
      db,
      claim,
      { sourceCommit: "a".repeat(40), trigger: "SCHEDULE" },
      () => async (target) => {
        fetched.push(target);
        return new Response(
          target === ticketsUrl ? liveAdmission : captures[urls.indexOf(target)].body,
          {
            headers: { "content-type": acquisition[urls.indexOf(target)].contentType! },
          },
        );
      },
    );
    assert.deepEqual(fetched, urls);
    const stored = await db.importerRecipeCaptureRun.findFirstOrThrow({
      where: { pinId: claim.pin.attemptId },
      include: { stagedAttempt: true, bodies: true },
    });
    const manifest = readSealedRecipeManifest(stored.manifest, stored.manifestSha256);
    assert(manifest?.version === 3);
    if (!supplement) assert.equal(manifest.pairSha256, pairSha256);
    assert.equal(manifest.documents.at(-1)?.maxBytes, supplement ? undefined : childDeclaration);
    assert.equal(manifest.documents.at(-1)?.bytes, Buffer.byteLength(liveAdmission));
    assert.equal(manifest.documents.at(-1)?.sha256, sha256Text(liveAdmission));
    assert.equal(stored.bodies.length, urls.length + 1);
    const completed = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
    assert(completed.nextRunAt && completed.lastSuccessAt);
    if (result.status !== "failed")
      assert.equal(completed.nextRunAt.getTime() - completed.lastSuccessAt.getTime(), 86_400_000);
    return { result, stored, attemptId: claim.pin.attemptId };
  };
  const inspectRepair = async (attemptId: string) => {
    const pending = await readRecipeImportEvent(db, attemptId);
    assert(pending?.profile === "program-repair");
    const event = programRepairEvent.parse((await prepareRecipeImportEvent(db, pending)).event);
    const repair = { event, actorId: OPERATOR_ID };
    const inspection = await reviewProgramRepairEvent(db, {
      ...repair,
      operation: "inspectProgramRepairEvent",
    });
    return { repair, inspection };
  };
  const quiet = await run();
  assert.deepEqual(quiet.result, { status: "unchanged" });
  assert.equal(quiet.stored.stagedAttempt?.status, "UNCHANGED");
  assert.deepEqual(await baseline(), before);

  const warning = await run(true);
  assert.deepEqual(warning.result, { status: "reviewPending" });
  assert.equal(warning.stored.stagedAttempt?.status, "REVIEW");
  const queue = complete ? "review-v2" : "admission-warning-v1";
  const key = "import-candidate-" + queue + "-recipe-" + warning.attemptId;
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
  assert.equal(event.decision, complete ? "completeCandidateHold" : "admissionWarningHold");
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
  assert.equal(held.reason, complete ? "unresolvedCandidate" : "ordinaryAdmissionUnproven");
  assert.deepEqual(await reviewProgramCandidateHold(db, command), held);
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
  assert.deepEqual(await baseline(), before);

  if (complete && !supplement) {
    const same = await run(true);
    assert.equal(await readRecipeImportEvent(db, same.attemptId), null);
    // The identical source warning now accompanies a new difference in the catalogue.
    const where = { id: edition.id };
    await db.festivalEdition.update({ where, data: { endDate: new Date("2027-06-07") } });
    const changed = await run(true);
    assert.deepEqual(changed.result, { status: "reviewPending" });
    const pending = await readRecipeImportEvent(db, changed.attemptId);
    assert(pending?.profile === "candidate" && pending.decision === "completeCandidateHold");
    const fresh = programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(db, pending)).event,
    );
    const inspection = await reviewProgramCandidateHold(db, {
      operation: "inspectProgramCandidateEvent",
      actorId: OPERATOR_ID,
      event: fresh,
    });
    assert(inspection.status === "ready" && "changeCount" in inspection && inspection.changeCount);
    assert.notEqual(inspection.decisionSha256, ready.decisionSha256);
    assert.equal(
      (await reviewProgramCandidateHold(db, { ...command, event: fresh })).reason,
      "intentMismatch",
    );
    await db.festivalEdition.update({ where, data: { endDate: new Date(endDate) } });
    assert.deepEqual(await baseline(), before);
  }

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
  if (!complete) {
    // The page keeps its offer after the last ticket. The stale state needs a decision.
    const soldOut = await run(false, false, "<p>All festival tickets are sold out.</p>");
    assert.deepEqual(soldOut.result, { status: "reviewPending" });
    const pending = await readRecipeImportEvent(db, soldOut.attemptId);
    assert(pending?.profile === "candidate" && pending.decision === "admissionWarningHold");
    const fresh = programCandidateReviewEvent.parse(
      (await prepareRecipeImportEvent(db, pending)).event,
    );
    const contradiction = { operation: "inspectProgramCandidateEvent", event: fresh } as const;
    const inspection = await reviewProgramCandidateHold(db, {
      ...contradiction,
      actorId: OPERATOR_ID,
    });
    assert.equal(inspection.status, "ready", JSON.stringify(inspection));
    assert.match(JSON.stringify(inspection), /All festival tickets are sold out/);
  }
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
      assert.equal(observed?.observedAt.toISOString(), manifest?.documents.at(-1)?.observedAt);
      assert.equal(observed?.contentHash, manifest?.documents.at(-1)?.sha256);
      assert.equal(observed?.observedValue, field === "ticketsUrl" ? seller : "available");
    }
    assert.deepEqual((await run()).result, { status: "unchanged" });
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 1);
    if (navigation) {
      // The parser breaks while the ticket page offers no ordinary admission. The homepage link remains.
      const failed = await run(true, true);
      assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
      const { repair, inspection } = await inspectRepair(failed.attemptId);
      assert(inspection.status === "ready", JSON.stringify(inspection));
      const state = () =>
        Promise.all([
          db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId: source.id } }),
          db.festivalSource.findUniqueOrThrow({ where: { id: source.id } }),
          db.adminAuditEntry.count({
            where: {
              action: "ingestion.recipe.program-repair.prepared",
              resourceKey: source.id,
            },
          }),
        ]);
      const failedState = await state();
      assert.equal(failedState[2], 0);
      const refused = await reviewProgramRepairEvent(db, {
        ...repair,
        operation: "applyProgramRepairEvent",
        caseId: inspection.caseId,
        source: recipe.source
          .replace(
            'const warning = tickets.body.includes("Sold out");',
            `const soon = tickets.body.includes("Sales open soon");
             const warning = soon || tickets.body.includes("Sold out");`,
          )
          .replace("if (!warning)", "if (soon) facts.ticketsUrl = tickets.url;\n if (!warning)")
          .replace('field.startsWith("ticket")', 'field.startsWith("ticket") && !soon'),
      });
      assert.partialDeepStrictEqual(refused, {
        status: "blocked",
        reason: "selectionRefused",
        detail: "Executable recipe selection requires verified ordinary admission",
        replay: { caseId: inspection.caseId, originalFailure: inspection.originalFailure },
      });
      assert.deepEqual(await state(), failedState);
      assert.deepEqual((await inspectRepair(failed.attemptId)).inspection, inspection);
    }
    if (supplement) {
      assert.equal(saved.evidence.find((item) => item.field === "lineup")?.sourceUrl, listUrl);
      const last = await run(true);
      const warning = await readRecipeImportEvent(db, last.attemptId);
      assert(warning?.profile === "candidate" && warning.decision === "completeCandidateHold");
      const fresh = programCandidateReviewEvent.parse(
        (await prepareRecipeImportEvent(db, warning)).event,
      );
      const inspectionHold = await reviewProgramCandidateHold(db, {
        operation: "inspectProgramCandidateEvent",
        actorId: OPERATOR_ID,
        event: fresh,
      });
      assert(inspectionHold.status === "ready" && "decisionSha256" in inspectionHold);
      const receipt = await reviewProgramCandidateHold(db, {
        ...command,
        event: fresh,
        decisionSha256: inspectionHold.decisionSha256,
      });
      assert.equal(receipt.reason, "unresolvedCandidate");
      const failed = await run(false, true);
      assert.deepEqual(failed.result, { status: "failed", reason: "parser_error" });
      const { repair, inspection } = await inspectRepair(failed.attemptId);
      assert(inspection.status === "readyDocuments", inspection.status);
      const failedTicket = inspection.failed.extraDocuments?.at(-1);
      assert(failedTicket && "url" in failedTicket);
      assert.equal(failedTicket.url, ticketsUrl);
      const apply = {
        ...repair,
        operation: "applyProgramRepairEvent" as const,
        caseId: inspection.caseId,
        source: recipe.source.replace(
          "!JSON.parse(tickets.body).control",
          "!(JSON.parse(tickets.body).control || JSON.parse(tickets.body).action)",
        ),
      };
      // The selection opens the first repeatable-read transaction after the repair is prepared.
      const applyAfter = (change: () => Promise<unknown>) =>
        reviewProgramRepairEvent(
          new Proxy(db, {
            get(target, key) {
              if (key !== "$transaction") return Reflect.get(target, key);
              return async (...args: Parameters<typeof db.$transaction>) => {
                if (args[1]?.isolationLevel === "RepeatableRead") await change();
                return target.$transaction(...args);
              };
            },
          }),
          apply,
        );
      const setEndDate = (value: string) =>
        db.festivalEdition.update({
          where: { id: edition.id },
          data: { endDate: new Date(value) },
        });
      assert.deepEqual(await applyAfter(() => setEndDate("2027-06-07")), {
        status: "blocked",
        reason: "selectionRefused",
        detail: "Executable recipe catalogue baseline changed",
      });
      await setEndDate(endDate);
      const setGeneration = (generation: number) =>
        db.importerRecipeActivation.update({
          where: { sourceId: source.id },
          data: { generation },
        });
      const { generation } = inspection;
      assert.deepEqual(await applyAfter(() => setGeneration(generation + 1)), {
        status: "blocked",
        reason: "caseNotCurrent",
      });
      await setGeneration(generation);
      const applied = await reviewProgramRepairEvent(db, apply);
      assert(applied.status === "applied", JSON.stringify(applied));
      assert.deepEqual((await run(false, true)).result, { status: "unchanged" });
    }
  }
}

test("required HTML grows past its legacy declaration without replacing the approved pair", (t) =>
  exerciseRequiredHtml(t, false));
test("per-document proof preserves required HTML selection, ordinary work and warning hold", (t) =>
  exerciseRequiredHtml(t, true));
test("complete pair publishes the verified destination and retains the actual stock page proof", (t) =>
  exerciseRequiredHtml(t, false, true));
test("a pinned external JSON supplement keeps primary proof and supports parser-only repair", (t) =>
  exerciseRequiredHtml(t, false, true, "json"));
test("a pinned .js JSON supplement keeps its media type through review, publication and repair", (t) =>
  exerciseRequiredHtml(t, false, true, "js"));

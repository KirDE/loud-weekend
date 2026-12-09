import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { Prisma } from "@prisma/client";
import { OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import {
  drainImportEvents,
  prepareImportEvent,
  verifyDispatchEvent,
} from "../lib/ingestion/import-events.ts";
import {
  claimDueSources,
  claimNextDueSource,
  claimRecipeSourceLease,
} from "../lib/ingestion/lease.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  readActiveStoredRecipe,
} from "../lib/ingestion/recipes/activation.ts";
import type { CaptureAcquisition } from "../lib/ingestion/recipes/capture.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  programRepairEvent,
  readProgramRepairEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { nativeProgramFailureAction } from "../lib/ingestion/recipes/program-repair-event.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import {
  type ProgramSelectionEvidence,
  programSelectionReceiptKey,
  recipeSelectionAction,
} from "../lib/ingestion/recipes/program-selection.ts";
import { reviewRecipeLineupEvent } from "../lib/ingestion/recipes/review-lineup.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { prepareProgramCaptureSet } from "../lib/ingestion/recipes/sealed-replay.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const editionYear = 2027;
const startDate = new Date("2027-07-07");
const endDate = new Date("2027-07-10");
const continuationText = "More artists will be announced.";
const artistPathPrefix = "/artists/";

async function fixture(t: TestContext, variant?: "extraOutput") {
  const key = randomUUID();
  const origin = `https://selection-${key}.example.test`;
  const sourceUrl = origin + "/";
  const binding = recipeBinding.parse({
    version: 1,
    bindingId: "program-selection",
    revision: 2,
    editionYear,
    origin,
    entryPath: "/",
    documentPaths: ["/"],
  });
  const admin = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const editor = await db.user.create({
    data: { email: key + "-editor@example.test", role: "EDITOR" },
  });
  const festival = await db.festival.create({
    data: {
      slug: "program-" + key,
      name: "Program selection festival",
      genres: [],
      country: "Germany",
      countryCode: "DE",
      officialUrl: sourceUrl,
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: editionYear,
      startDate,
      endDate,
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "AVAILABLE",
      ticketsUrl: origin + "/tickets",
      sourceUpdatedAt: new Date(0),
    },
  });
  const future = new Date(Date.now() + 7200_000);
  const source = await db.festivalSource.create({
    data: {
      id: "01-test-program-" + key,
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear,
      url: sourceUrl,
      strategies: ["official_markup"],
      parserKey: "official_markup",
      configurationBackfilledAt: new Date(),
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      enabled: true,
      nextRunAt: future,
      consecutiveFailures: 1,
      failureStartedAt: new Date(Date.now() - 3_600_000),
      lastError: "fetch_error",
    },
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  t.after(() => db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } }));
  const recipe = {
    version: 2,
    recipeId: "program-selection",
    revision: 2,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `
      function parse(input) {
        const doc = input.documents[0];
        const $ = cheerio.load(doc.body);
        const text = $( ".range" ).text();
        const [, first, last] = /^(\\d+) - (\\d+) July 2027$/.exec(text);
        const day = (number) => "2027-07-" + number.padStart(2, "0");
        const startDate = day(first);
        const endDate = day(last);
        const items = $("main a").toArray().map((node) => {
          const href = $(node).attr("href");
          return {value: $(node).text(), href, url: new URL(href, doc.url).href};
        });
        return {
          candidate: {
            schemaVersion: 1, festivalSlug: "${festival.slug}", sourceUrl:doc.url, fetchedAt:doc.observedAt,
            evidence: ["startDate","endDate","lineup"].map((field) => ({
              field, sourceUrl:doc.url, observedAt:doc.observedAt
            })), warnings:[], observedEditionYears:[2027], startDate, endDate,
            lineup:items.map(x=>x.value), artistListMode:"additive", lineupScope:"announcement",
            ${variant === "extraOutput" ? 'ticketStatus: "sold_out",' : ""}
          },
          sourceProof: {
            document: doc.stepId, scope: "main", heading: { selector:"h1", text:$("h1").text() },
            continuation: { selector:".note", text:$(".note").text() },
            interval:{selector:".range", startDate, endDate, cardCount:items.length, rangeText:text}, items
          }
        };
      }
    `,
  };
  const registered = await registerRecipeDraft(db, { ...scope, draftRevision: 2 }, binding, recipe);
  assert("auditId" in registered);
  const body = `<head><link rel="canonical" href="${sourceUrl}"></head><body>
    <p class="range">7 - 10 July 2027</p><p class="edition-year">2027</p>
    <main><h1>Festival 2027</h1><p class="note">${continuationText}</p>
    <p class="organizer">Fixture Organizer</p><div class="acts">
    <div class="only-first"><a href="/artists/first">First Artist</a></div>
    <a href="/artists/second">Second Artist</a></div></main>
    </body>`;
  const baseline = await readRecipeCatalogueContext(db, edition.id, 3);
  const target = async (archive = body) => {
    const observedAt = new Date(Date.now() - 1000).toISOString();
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const captures = [{ body: archive, url: sourceUrl, format: "html" as const, observedAt }];
    const acquisition: [CaptureAcquisition] = [
      {
        requestedUrl: sourceUrl,
        finalUrl: sourceUrl,
        status: 200,
        redirects: [],
        contentType: "text/html",
      },
    ];
    const sealed = prepareProgramCaptureSet(binding, recipe, captures, expiresAt, acquisition);
    const result = await runRecipeProgram(recipe.source, programCaptureInput(binding, captures));
    assert(result.status === "parsed");
    const programEvidence: ProgramSelectionEvidence = {
      version: 1,
      acquisition,
      expiresAt,
      programSha256: sealed.manifest.programSha256,
      baselineSha256: migrationDigest(baseline),
      manifestSha256: sealed.sha256,
      registrationAuditId: registered.auditId,
      outputSha256: migrationDigest(result.value),
      allowedFields: ["lineup"],
      artistPathPrefix,
      continuationText,
    };
    return { revision: 2, captures, programEvidence };
  };
  const selectPredecessor = async (
    profile: "lineup" | "smallerLineup" | "organizer" = "lineup",
  ) => {
    const predecessor = {
      version: 1,
      recipeId: "program-predecessor",
      revision: 1,
      steps: [
        {
          id: "entry",
          access: { kind: "entry" },
          format: "html",
          ...(profile === "organizer"
            ? {
                edition: { kind: "html", selector: ".edition-year" },
                fields: { organizerName: { kind: "html", selector: ".organizer" } },
              }
            : {
                section: "main",
                edition: {
                  kind: "html",
                  selector: "h1",
                  yearAffixes: { before: "Festival ", after: "" },
                },
                fields: { lineup: { kind: "html", selector: "a" } },
                lineupLinkInterval: {
                  dateSelector: ".range",
                  dateLabel: {
                    daySeparator: " - ",
                    monthPrefix: " ",
                    monthName: "July",
                    monthNumber: 7,
                  },
                  linkContainer: profile === "lineup" ? ".acts" : ".only-first",
                  artistPathPrefix,
                  continuationSelector: ".note",
                  continuationText,
                },
              }),
        },
      ],
    };
    await registerRecipeDraft(db, scope, { ...binding, revision: 1 }, predecessor);
    return changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Select the fixture predecessor",
      target: { revision: 1, captures: (await target()).captures },
    });
  };
  return { scope, festival, edition, source, editor, body, baseline, target, selectPredecessor };
}

test("the verified direct program selects and claims V3 without mutating schedule or catalogue", async (t) => {
  const f = await fixture(t);
  await f.selectPredecessor();
  const target = await f.target();
  const command = { ...f.scope, expectedGeneration: 1, target, reason: "Review executable lineup" };
  assert.deepEqual(await changeRecipeActivation(db, command), {
    sourceId: f.source.id,
    revision: 2,
    generation: 2,
  });
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.deepEqual({ ...source, legacyReviewAfter: null }, f.source);
  const receipt = await findRecipeActivationReceipt(db, command);
  assert(receipt);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  const auditBody = JSON.stringify(audit.afterValue);
  assert(auditBody.includes(target.programEvidence.outputSha256));
  assert(auditBody.includes("First Artist"));
  assert(!auditBody.includes(target.captures[0].body));
  const intent = audit.metadata as Record<string, unknown>;
  assert.match(String(intent[programSelectionReceiptKey]), /^[0-9a-f]{64}$/);

  const selected = await db.$transaction((tx) =>
    readActiveStoredRecipe(tx, f.source.id, "preview"),
  );
  assert(selected?.kind === "program");
  assert.deepEqual(selected.programAuthority, {
    sourceUrl: f.source.url,
    festivalSlug: f.festival.slug,
    editionYear,
    allowedFields: ["lineup"],
    artistPathPrefix,
    continuationText,
  });
  const lease = { owner: randomUUID(), ttlMs: 120000 };
  assert.equal(await claimRecipeSourceLease(db, { ...f.scope, ...lease }), null);
  assert.deepEqual(
    await claimDueSources(db, { ...lease, now: new Date(), limit: 1, manualSource: f.scope }),
    [],
  );
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: new Date(0) } });
  const claimed = await claimNextDueSource(db, { ...lease, now: new Date() });
  assert(claimed?.kind === "recipe");
  assert.equal(claimed.lease.id, f.source.id);
  assert.deepEqual(claimed.catalogueContext, f.baseline);
  assert.deepEqual(claimed.pin.program, {
    programSha256: selected.programSha256,
    authority: selected.programAuthority,
  });
  const pinned = await db.recipeAttemptPin.findUniqueOrThrow({
    where: { id: claimed.pin.attemptId },
  });
  assert.deepEqual(pinned.catalogueContext, f.baseline);
  assert.equal(pinned.generation, 2);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.festival.slug } }), 0);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { festivalSlug: f.festival.slug } }),
    0,
  );
  assert.deepEqual(await db.festivalEdition.findUnique({ where: { id: f.edition.id } }), f.edition);
  assert.equal(
    (
      await changeRecipeActivation(db, {
        ...f.scope,
        expectedGeneration: 2,
        target: { revision: 1, captures: target.captures },
        reason: "Exercise generation rollback",
      })
    ).generation,
    3,
  );
  assert.deepEqual(await findRecipeActivationReceipt(db, command), receipt);
  assert.equal(
    await findRecipeActivationReceipt(db, {
      ...command,
      target: {
        ...target,
        programEvidence: { ...target.programEvidence, outputSha256: "0".repeat(64) },
      },
    }),
    null,
  );
});

test("the ordinary program attempt can publish and replay its exact lineup event", async (t) => {
  const f = await fixture(t);
  await f.selectPredecessor();
  await db.user.create({
    data: { id: OPERATOR_ID, email: "program-operator@example.test", role: "ADMIN" },
  });
  const target = await f.target();
  await changeRecipeActivation(db, {
    ...f.scope,
    expectedGeneration: 1,
    target,
    reason: "Select the reviewed lineup program",
  });
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: new Date(0) } });
  const claim = await claimNextDueSource(db, {
    owner: randomUUID(),
    ttlMs: 120000,
    now: new Date(),
  });
  assert(claim?.kind === "recipe" && claim.lease.id === f.source.id && claim.pin.program);
  const requests: string[] = [];
  const result = await executeDueRecipe(
    db,
    claim,
    { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
    () => async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, "manual");
      const response = new Response(f.body, { headers: { "content-type": "text/html" } });
      return Object.defineProperty(response, "url", { value: url });
    },
  );
  assert.deepEqual(result, { status: "reviewPending" });
  assert.deepEqual(requests, [f.source.url]);
  const outbox = await readRecipeImportEvent(db, claim.pin.attemptId);
  assert(outbox);
  const event = lineupReviewEvent.parse((await prepareImportEvent(db, outbox)).event);
  const inspected = await reviewRecipeLineupEvent(db, {
    actorId: OPERATOR_ID,
    operation: "inspectLineupEvent",
    event,
  });
  assert(inspected.status === "ready", JSON.stringify(inspected));
  assert.equal(inspected.proof.additions.length, 2);
  const command = {
    actorId: OPERATOR_ID,
    operation: "approveLineupEvent" as const,
    event,
    proofSha256: inspected.proof.proofSha256,
  };
  const approved = await reviewRecipeLineupEvent(db, command);
  assert(approved.status === "approved" && approved.publicationId);
  assert.deepEqual(await reviewRecipeLineupEvent(db, command), approved);
  const lineup = await db.lineupEntry.findMany({
    where: { editionId: f.edition.id },
    orderBy: { position: "asc" },
    select: { artist: { select: { name: true } } },
  });
  assert.deepEqual(
    lineup.map(({ artist }) => artist.name),
    ["First Artist", "Second Artist"],
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.festival.slug } }), 1);
});

test("only a current sealed native parser failure emits its exact repair event", async (t) => {
  const f = await fixture(t);
  await changeRecipeActivation(db, {
    ...f.scope,
    expectedGeneration: 0,
    target: await f.target(),
    reason: "Select the executable lineup",
  });
  const attempt = async (result: "parser" | "runtime" | "fetch") => {
    await db.festivalSource.update({
      where: { id: f.source.id },
      data: { nextRunAt: new Date(0) },
    });
    const claim = await claimNextDueSource(db, {
      owner: randomUUID(),
      ttlMs: 120000,
      now: new Date(),
    });
    assert(claim?.kind === "recipe" && claim.lease.id === f.source.id && claim.pin.program);
    const body =
      result === "parser"
        ? f.body.replace(continuationText, "The lineup is final.")
        : f.body.replace("7 - 10 July 2027", "Unknown dates");
    const response =
      result === "fetch"
        ? new Response(null, { status: 404 })
        : new Response(body, { headers: { "content-type": "text/html" } });
    assert.deepEqual(
      await executeDueRecipe(
        db,
        claim,
        { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
        () => async (url) => Object.defineProperty(response, "url", { value: url }),
      ),
      { status: "failed", reason: result === "fetch" ? "fetch_error" : "parser_error" },
    );
    return claim.pin.attemptId;
  };

  const attemptId = await attempt("parser");
  const outbox = await readRecipeImportEvent(db, attemptId);
  assert(outbox?.profile === "program-repair");
  const audit = await db.adminAuditEntry.findUniqueOrThrow({
    where: { id: outbox.failureAuditId },
  });
  assert.equal(audit.action, nativeProgramFailureAction);
  const event = programRepairEvent.parse((await prepareImportEvent(db, outbox)).event);
  assert.equal(event.failureAuditId, audit.id);
  assert.equal(event.attemptId, attemptId);
  assert.equal(event.sourceId, f.source.id);
  const ready = { ready: true, obsolete: false };
  const obsolete = { ready: false, obsolete: true };
  assert.deepEqual(await verifyDispatchEvent(db, event), ready);
  assert.deepEqual(
    await verifyDispatchEvent(db, { ...event, failureAuditId: "wrong-audit" }),
    obsolete,
  );
  assert.deepEqual(await prepareImportEvent(db, outbox, new Date(Date.now() + 8 * 86400_000)), {});

  const fake = await db.adminAuditEntry.create({
    data: {
      action: "ingestion.recipe.program-repair.prepared",
      actorLabel: audit.actorLabel,
      resourceKey: audit.resourceKey,
      createdAt: audit.createdAt,
      metadata: audit.metadata as Prisma.InputJsonValue,
    },
  });
  const key = "import-event-recipe-" + attemptId;
  const row = await db.operationalState.findUniqueOrThrow({ where: { key } });
  const payload = row.payload as Prisma.JsonObject;
  const forged = { ...payload, failureAuditId: fake.id };
  await db.operationalState.update({ where: { key }, data: { payload: forged } });
  assert.deepEqual(await prepareImportEvent(db, { ...outbox, failureAuditId: fake.id }), {});
  await db.operationalState.update({ where: { key }, data: { payload } });

  const oldSource = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.equal(oldSource.nextRunAt!.getTime() - oldSource.lastAttemptAt!.getTime(), 6 * 3600_000);
  const sent: unknown[] = [];
  assert.deepEqual(
    await drainImportEvents(db, async (notice) => {
      assert.deepEqual(notice, event);
      throw new Error("Synthetic receiver outage");
    }),
    { delivered: 0, failed: 1 },
  );
  const retry = await db.operationalState.findUniqueOrThrow({ where: { key } });
  const retryPayload = retry.payload as Prisma.JsonObject;
  assert.equal(retryPayload.status, "pending");
  assert(new Date(String(retryPayload.notBefore)) > new Date());
  await db.operationalState.update({ where: { key }, data: { payload } });
  await drainImportEvents(db, async (notice) => {
    sent.push(notice);
  });
  await drainImportEvents(db, async (notice) => {
    sent.push(notice);
  });
  assert.deepEqual(sent, [event]);
  assert.equal(await readProgramRepairEvent(db, event), outbox.completedAt);
  assert.deepEqual(await db.festivalSource.findUnique({ where: { id: f.source.id } }), oldSource);

  const fetchAttemptId = await attempt("fetch");
  assert.equal(await readRecipeImportEvent(db, fetchAttemptId), null);
  assert.deepEqual(await verifyDispatchEvent(db, event), obsolete);
  const replacementId = await attempt("runtime");
  const replacement = await readRecipeImportEvent(db, replacementId);
  assert(replacement?.profile === "program-repair");
  const current = programRepairEvent.parse((await prepareImportEvent(db, replacement)).event);
  assert.deepEqual(await verifyDispatchEvent(db, event), obsolete);
  assert.deepEqual(await verifyDispatchEvent(db, current), ready);
  await changeRecipeActivation(db, {
    ...f.scope,
    expectedGeneration: 1,
    target: null,
    reason: "Restore the legacy source",
  });
  assert.deepEqual(await verifyDispatchEvent(db, current), obsolete);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: f.festival.slug } }), 0);
});

test("selection requires exact code, review, source evidence and the current V3 snapshot", async (t) => {
  const f = await fixture(t);
  await f.selectPredecessor();
  const target = await f.target();
  const command = {
    ...f.scope,
    expectedGeneration: 1,
    target,
    reason: "Review native program scope",
  };
  await assert.rejects(
    changeRecipeActivation(db, { ...command, actorId: f.editor.id }),
    /administrator/,
  );
  await assert.rejects(
    changeRecipeActivation(db, { ...command, target: { revision: 2, captures: target.captures } }),
    /exact reviewed direct evidence/,
  );
  for (const [changes, error] of [
    [{ registrationAuditId: "different-audit" }, /registration or source did not match/],
    [{ programSha256: "0".repeat(64) }, /one exact approved HTML document/],
    [{ outputSha256: "0".repeat(64) }, /differs from the reviewed output/],
    [{ manifestSha256: "0".repeat(64) }, /selection manifest/],
    [{ baselineSha256: "0".repeat(64) }, /catalogue baseline changed/],
    [{ continuationText: "Other notice." }, /programLineupUnproven/],
  ] as const) {
    await assert.rejects(
      changeRecipeActivation(db, {
        ...command,
        target: { ...target, programEvidence: { ...target.programEvidence, ...changes } },
      }),
      error,
    );
  }
  const drift = await f.target(f.body.replace("7 - 10 July", "8 - 11 July"));
  await assert.rejects(
    changeRecipeActivation(db, { ...command, target: drift }),
    /recipeEditionDatesMismatch/,
  );
  await assert.rejects(
    changeRecipeActivation(db, {
      ...command,
      target: {
        ...target,
        programEvidence: {
          ...target.programEvidence,
          acquisition: [
            { ...target.programEvidence.acquisition[0], finalUrl: f.source.url + "different/" },
          ],
        },
      },
    }),
    /selection transport/,
  );

  const invoke = db.$transaction.bind(db) as (
    callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
    options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
  ) => Promise<unknown>;
  let baselineChanged = false;
  const racedTransaction = async (...args: Parameters<typeof invoke>) => {
    const result = await invoke(...args);
    if (!baselineChanged && args[1]?.isolationLevel === "RepeatableRead") {
      baselineChanged = true;
      await db.festivalEdition.update({
        where: { id: f.edition.id },
        data: { startDate: new Date("2027-07-08") },
      });
    }
    return result;
  };
  await assert.rejects(
    changeRecipeActivation({ $transaction: racedTransaction as typeof db.$transaction }, command),
    /selection evidence is no longer current/,
  );
  assert(baselineChanged);
  assert.equal(await db.importerRecipeActivation.count({ where: { sourceId: f.source.id } }), 1);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: recipeSelectionAction, resourceKey: f.source.id },
    }),
    1,
  );
});

test("an executable lineup cannot enter the unverified legacy lane", async (t) => {
  const f = await fixture(t);
  const target = await f.target();
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: new Date(0) } });
  const owner = randomUUID();
  const [legacy] = await claimDueSources(db, {
    owner,
    now: new Date(),
    ttlMs: 120000,
    limit: 1,
    manualSource: f.scope,
  });
  assert.equal(legacy?.id, f.source.id);
  const locked = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  await assert.rejects(
    changeRecipeActivation(db, {
      ...f.scope,
      expectedGeneration: 0,
      target,
      reason: "Preserve the live lease",
    }),
    /must preserve the current lineup authority/,
  );
  assert.deepEqual(await db.festivalSource.findUnique({ where: { id: f.source.id } }), locked);
  assert.equal(await db.importerRecipeActivation.count({ where: { sourceId: f.source.id } }), 0);
});

test("an executable lineup cannot replace other fields or change reviewed ordered coverage", async (t) => {
  for (const [profile, reason] of [
    ["organizer", /must preserve the current lineup authority/],
    ["smallerLineup", /changed the reviewed lineup observation/],
  ] as const) {
    const f = await fixture(t);
    await f.selectPredecessor(profile);
    await assert.rejects(
      changeRecipeActivation(db, {
        ...f.scope,
        expectedGeneration: 1,
        target: await f.target(),
        reason: "Verify executable recipe scope and parity",
      }),
      reason,
    );
    assert.deepEqual(
      await db.importerRecipeActivation.findUnique({
        where: { sourceId: f.source.id },
        select: { revision: true, generation: true },
      }),
      { revision: 1, generation: 1 },
    );
  }
});

test("out-of-scope output and a stored pointer without an approval cannot gain native authority", async (t) => {
  const extra = await fixture(t, "extraOutput");
  await assert.rejects(
    changeRecipeActivation(db, {
      ...extra.scope,
      expectedGeneration: 0,
      target: await extra.target(),
      reason: "Verify ticket fields are outside lineup authority",
    }),
    /programCandidateOutOfScope/,
  );
  const f = await fixture(t);
  await db.importerRecipeActivation.create({
    data: { sourceId: f.source.id, revision: 2, generation: 1 },
  });
  await db.festivalSource.update({ where: { id: f.source.id }, data: { nextRunAt: new Date(0) } });
  assert.deepEqual(
    await claimNextDueSource(db, { owner: randomUUID(), ttlMs: 120000, now: new Date() }),
    { kind: "recipeBlocked", reason: "selectionNotApplicable" },
  );
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: f.source.id } }), 0);
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: f.source.id } });
  assert.equal(source.consecutiveFailures, 2);
  assert.equal(source.leaseOwner, null);
  assert.equal(source.nextRunAt!.getTime() - source.lastAttemptAt!.getTime(), 6 * 3600_000);
});

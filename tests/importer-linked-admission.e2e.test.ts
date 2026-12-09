import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { isPrismaSerializationConflict } from "../lib/prisma-errors.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import {
  drainImportEvents,
  prepareImportEvent,
  verifyDispatchEvent,
} from "../lib/ingestion/import-events.ts";
import {
  claimDueSources,
  claimRecipeSourceLease,
  releaseOwnedSourceLease,
} from "../lib/ingestion/lease.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { migrationDigest } from "../lib/ingestion/recipe-migration-parity.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  pinActiveRecipe,
} from "../lib/ingestion/recipes/activation.ts";
import {
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import {
  purgeExpiredRecipeCaptureBodies,
  replayStoredRecipeCaptures,
  storeRecipeCaptures,
} from "../lib/ingestion/recipes/capture-store.ts";
import { readRecipeCatalogueContext } from "../lib/ingestion/recipes/catalogue-context.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  admissionReviewEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import {
  approveLinkedAdmissionReview,
  inspectLinkedAdmissionReview,
  reviewLinkedAdmissionEvent,
} from "../lib/ingestion/recipes/review-linked-admission.ts";
import {
  inspectStagedRecipeReview,
  lockCompletedRecipeCandidate,
} from "../lib/ingestion/recipes/review-preflight.ts";
import { stageRecipeReview } from "../lib/ingestion/recipes/review-staging.ts";
import { rejectRecipeReview } from "../lib/ingestion/recipes/review-rejection.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  sealRecipeCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const dates = '<p class="dates">26-29 Aug 2027</p>';
const link = '<a id="admission" href="/admission">Tickets</a>';
const home = dates + link;
const tickets =
  dates +
  '<article><h2>Ordinary Admission</h2><p class="when">August 2027</p>' +
  '<p class="stock">On sale</p><div class="offer">' +
  "<span>Full Price</span><span>£120.00</span>" +
  '<a href="https://seller.example.test/event/AB12">Buy</a></div></article>';
const revision = 1;
const marker = { kind: "html", selector: ".dates", dateRange: "englishMonthDayRange" };
const recipe = {
  version: 1,
  recipeId: "linked-admission-fixture",
  revision,
  linkedAdmission: true,
  steps: [
    {
      id: "home",
      access: { kind: "entry" },
      format: "html",
      section: "body",
      edition: marker,
      fields: {},
    },
    {
      id: "admission",
      access: { kind: "link", from: "home", selector: "#admission", targetPath: "/admission" },
      format: "html",
      section: "body",
      edition: marker,
      fields: {
        ordinaryAdmission: {
          kind: "pricedProducts",
          cardSelector: "article",
          productSelector: "h2",
          productLabels: ["Ordinary Admission"],
          productDateSelector: ".when",
          stockSelector: ".stock",
          soldOutText: "Sold Out",
          offerSelector: ".offer",
          priceSelector: "span",
          fullPriceLabels: ["Full Price"],
          buySelector: "a",
          buyText: "Buy",
          currency: "GBP",
          sellerOrigin: "https://seller.example.test",
          sellerPathPrefix: "/event/",
        },
      },
    },
  ],
};

async function admissionFixture(t: TestContext) {
  const slug = "linked-admission-" + randomUUID();
  const origin = `https://${slug}.example.test`;
  const url = origin + "/";
  const childUrl = origin + "/admission";
  const binding = {
    version: 1,
    bindingId: "linked-admission-fixture",
    revision,
    origin,
    editionYear: 2027,
    entryPath: "/",
    documentPaths: ["/", "/admission"],
  };
  const actor = await db.user.create({ data: { email: slug + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Ordinary admission fixture",
      country: "United Kingdom",
      countryCode: "GB",
      officialUrl: origin,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: binding.editionYear,
      recordState: "CURRENT",
      startDate: new Date("2027-08-26"),
      endDate: new Date("2027-08-29"),
      ticketsUrl: childUrl,
      ticketStatus: "SOLD_OUT",
      completeness: "PARTIAL",
      status: "PARTIAL",
      sourceUpdatedAt: new Date(),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear: edition.year,
      url,
      strategies: ["official_markup"],
      parserKey: "manual_review",
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  const where = { id: source.id };
  t.after(() =>
    db.$transaction(async (tx) => {
      // The Quality workflow resets immutable fixture history after these suites.
      await tx.operationalState.deleteMany({
        where: {
          key: { startsWith: "import-event-recipe-" },
          payload: { path: ["sourceId"], equals: source.id },
        },
      });
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin } });
      await tx.festivalSource.update({ where, data: { enabled: false } });
    }),
  );
  const bodies = (observedAt: string) => [
    { url, body: home, observedAt, format: "html" as const },
    { url: childUrl, body: tickets, observedAt, format: "html" as const },
  ];
  const selectFixture = () =>
    // Install only in this disposable fixture. Protected selection is still unavailable.
    db.importerRecipeActivation.create({ data: { sourceId: source.id, generation: 1, revision } });
  const register = () => registerRecipeDraft(db, scope, binding, recipe);
  const claim = async () => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const lease = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(lease);
    return lease;
  };
  const fetchAndStage = async ({
    entryHtml = home,
    childHtml = tickets,
    childStatus = 200,
    childFinal = childUrl,
    pauseAfterEntry = false,
  } = {}) => {
    const attempt = await claim();
    const requests: string[] = [];
    const result = await executeDueRecipe(
      db,
      attempt,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (target, options) => {
        assert.equal(options?.redirect, "manual");
        assert([url, childUrl].includes(target));
        requests.push(target);
        const entry = target === url;
        if (entry && pauseAfterEntry)
          await db.importerRecipeOriginBudget.update({
            where: { origin },
            data: { retryAtMs: BigInt(Date.now() + 60_000) },
          });
        const response = new Response(entry ? entryHtml : childHtml, {
          status: entry ? 200 : childStatus,
          headers: { "content-type": "text/html" },
        });
        return Object.defineProperty(response, "url", { value: entry ? url : childFinal });
      },
    );
    const run = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: attempt.pin.attemptId },
      include: { stagedAttempt: { include: { candidate: true } } },
    });
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    assert(manifest?.version === 2);
    const state = await db.festivalSource.findUniqueOrThrow({ where });
    return {
      attempt,
      result,
      requests,
      run,
      manifest,
      state,
      candidate: run.stagedAttempt?.candidate,
    };
  };
  return {
    scope,
    binding,
    source,
    edition,
    origin,
    url,
    childUrl,
    bodies,
    register,
    selectFixture,
    claim,
    fetchAndStage,
  };
}

async function admissionSelectionInput(
  fixture: Awaited<ReturnType<typeof admissionFixture>>,
  {
    selectedRecipe = recipe,
    captures = fixture.bodies(new Date().toISOString()),
    expiresAt = new Date(Date.now() + 3_600_000).toISOString(),
    acquisition = captures.map(({ url }): CaptureAcquisition => ({
      requestedUrl: url,
      finalUrl: url,
      redirects: [],
      status: 200,
      contentType: "text/html",
    })),
  }: {
    selectedRecipe?: unknown;
    captures?: Capture[];
    expiresAt?: string;
    acquisition?: CaptureAcquisition[];
  } = {},
) {
  const baseline = await readRecipeCatalogueContext(db, fixture.edition.id, 4);
  const { sha256 } = sealRecipeCaptures(
    fixture.binding,
    selectedRecipe,
    captures,
    expiresAt,
    acquisition,
  );
  return {
    ...fixture.scope,
    expectedGeneration: 0,
    reason: "Select the exact verified linked-admission no-change case",
    target: {
      revision,
      captures,
      admissionEvidence: {
        version: 1 as const,
        manifestSha256: sha256,
        baselineSha256: migrationDigest(baseline),
        expiresAt,
        acquisition,
      },
    },
  };
}

test("linked selection uses direct no-change proof without changing the source schedule", async (t) => {
  const fixture = await admissionFixture(t);
  const where = { id: fixture.source.id };
  await fixture.register();
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "AVAILABLE" },
  });
  const change = await admissionSelectionInput(fixture);
  const owner = randomUUID();
  const manual = () =>
    claimDueSources(db, {
      owner,
      now: new Date(),
      ttlMs: 120_000,
      limit: 1,
      manualSource: fixture.scope,
    });
  const [legacy] = await manual();
  assert(legacy);
  await assert.rejects(changeRecipeActivation(db, change), /live legacy lease/);
  assert.equal(await pinActiveRecipe(db, fixture.source.id), null);
  assert.equal(await findRecipeActivationReceipt(db, change), null);
  assert.equal(await releaseOwnedSourceLease(db, { id: legacy.id, owner }), true);

  const scheduled = await db.festivalSource.update({
    where,
    data: {
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      nextRunAt: new Date(Date.now() + 3_600_000),
      lastAttemptAt: new Date(Date.now() - 3_600_000),
      lastSuccessAt: new Date(Date.now() - 86_400_000),
      lastError: "fetch_error",
      consecutiveFailures: 1,
      failureStartedAt: new Date(Date.now() - 3_600_000),
      httpEtag: '"before-selection"',
      httpLastModified: "Wed, 09 Dec 2026 10:00:00 GMT",
    },
  });
  const currentEdition = await db.festivalEdition.findUniqueOrThrow({
    where: { id: fixture.edition.id },
  });
  const selected = await changeRecipeActivation(db, change);
  assert.equal(selected.generation, 1);
  assert.equal(selected.revision, revision);
  const active = await pinActiveRecipe(db, fixture.source.id);
  assert.equal(active?.recipe.linkedAdmission, true);
  const after = await db.festivalSource.findUniqueOrThrow({ where });
  assert(after.legacyReviewAfter);
  assert.deepEqual({ ...after, legacyReviewAfter: scheduled.legacyReviewAfter }, scheduled);
  assert.deepEqual(
    await db.festivalEdition.findUnique({ where: { id: fixture.edition.id } }),
    currentEdition,
  );
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    0,
  );
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: fixture.source.id } }), 0);
  assert.equal(
    await claimRecipeSourceLease(db, { ...fixture.scope, owner: randomUUID(), ttlMs: 120_000 }),
    null,
  );
  const receipt = await findRecipeActivationReceipt(db, change);
  assert(receipt);
  assert.equal(receipt.generation, selected.generation);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  const { admissionProof: audited } = audit.afterValue as {
    admissionProof: { version: number; manifestSha256: string; baselineSha256: string };
  };
  assert.equal(audited.version, 1);
  assert.equal(audited.manifestSha256, change.target.admissionEvidence.manifestSha256);
  assert.equal(audited.baselineSha256, change.target.admissionEvidence.baselineSha256);
  assert(!JSON.stringify(audit.afterValue).includes(tickets));
  assert.deepEqual(
    await findRecipeActivationReceipt(db, {
      ...change,
      target: {
        ...change.target,
        captures: [...change.target.captures].reverse(),
        admissionEvidence: {
          ...change.target.admissionEvidence,
          acquisition: [...change.target.admissionEvidence.acquisition].reverse(),
        },
      },
    }),
    receipt,
  );

  const staged = await fixture.fetchAndStage();
  assert.deepEqual(staged.result, { status: "reviewPending" });
  assert.equal(staged.attempt.pin.generation, selected.generation);
  const protectedReview = await admissionReview(fixture, staged);
  assert.deepEqual(protectedReview.plan.changes, []);
  await changeRecipeActivation(db, {
    ...change,
    expectedGeneration: selected.generation,
    reason: "Restore the prior legacy route",
    target: null,
  });
  assert.equal(await pinActiveRecipe(db, fixture.source.id), null);
  assert.deepEqual(await findRecipeActivationReceipt(db, change), receipt);
  const { admissionEvidence: omitted, ...withoutEvidence } = change.target;
  assert.equal(await findRecipeActivationReceipt(db, { ...change, target: withoutEvidence }), null);
  assert.equal(omitted.version, 1);
});

test("native linked admission selects and seals an explicitly agreed route", async (t) => {
  const fixture = await admissionFixture(t);
  const [entry, child] = recipe.steps;
  const selectedRecipe = {
    ...recipe,
    steps: [
      entry,
      {
        ...child,
        access: {
          kind: "link",
          from: "home",
          selector: ".offered-admission",
          targetPath: "/admission",
          matchCount: 2,
        },
      },
    ],
  };
  const copied = link.replace('id="admission"', 'class="offered-admission"');
  const entryHtml = dates + copied + copied;
  await registerRecipeDraft(db, fixture.scope, fixture.binding, selectedRecipe);
  const current = await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "AVAILABLE" },
  });
  const captures = fixture
    .bodies(new Date().toISOString())
    .map((capture, i) => (i === 0 ? { ...capture, body: entryHtml } : capture));
  const intent = await admissionSelectionInput(fixture, { captures, selectedRecipe });
  assert.equal((await changeRecipeActivation(db, intent)).generation, 1);
  const active = await pinActiveRecipe(db, fixture.source.id);
  assert(active);
  const access = active.recipe.steps[1].access;
  assert(access.kind === "link");
  assert.equal(access.matchCount, 2);

  const staged = await fixture.fetchAndStage({ entryHtml });
  assert.deepEqual(staged.requests, [fixture.url, fixture.childUrl]);
  assert.deepEqual(staged.result, { status: "reviewPending" });
  assert.equal(staged.manifest.linkedAdmission?.link?.outcome, "approved");
  assert.equal(staged.manifest.linkedAdmission?.link?.form, "rootRelative");
  assert.deepEqual((await admissionReview(fixture, staged)).plan.changes, []);
  const refused = await fixture.fetchAndStage({
    entryHtml: entryHtml.replace('/admission"', '/elsewhere"'),
  });
  assert.deepEqual(refused.requests, [fixture.url]);
  assert.deepEqual(refused.result, { status: "failed", reason: "parser_error" });
  assert.equal(refused.manifest.linkedAdmission?.link?.outcome, "rejected");
  assert.equal(refused.candidate, undefined);
  assert.deepEqual(
    await db.festivalEdition.findUnique({ where: { id: fixture.edition.id } }),
    current,
  );
});

test("linked selection and a concurrent legacy claim cannot both commit", async (t) => {
  const fixture = await admissionFixture(t);
  await fixture.register();
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "AVAILABLE" },
  });
  const change = await admissionSelectionInput(fixture);
  const owner = randomUUID();
  const [selection, claim] = await Promise.allSettled([
    changeRecipeActivation(db, change),
    claimDueSources(db, {
      owner,
      now: new Date(),
      ttlMs: 120_000,
      limit: 1,
      manualSource: fixture.scope,
    }),
  ]);
  const legacyLease = claim.status === "fulfilled" ? claim.value[0] : undefined;
  assert.equal(Boolean(legacyLease), selection.status === "rejected");
  if (selection.status === "fulfilled") {
    assert.equal(
      (await pinActiveRecipe(db, fixture.source.id))?.generation,
      selection.value.generation,
    );
    assert(await findRecipeActivationReceipt(db, change));
    if (claim.status === "rejected") assert(isPrismaSerializationConflict(claim.reason));
  } else {
    assert(legacyLease);
    assert(
      isPrismaSerializationConflict(selection.reason) ||
        /cannot replace a live legacy lease/.test(String(selection.reason)),
    );
    assert.equal(await pinActiveRecipe(db, fixture.source.id), null);
    assert.equal(await findRecipeActivationReceipt(db, change), null);
    assert.equal(await releaseOwnedSourceLease(db, { id: legacyLease.id, owner }), true);
  }
});

test("linked selection rejects unreviewable direct proof and stale v4 baselines", async (t) => {
  const fixture = await admissionFixture(t);
  await fixture.register();
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "AVAILABLE" },
  });
  const change = await admissionSelectionInput(fixture);
  const { captures, admissionEvidence } = change.target;
  const [entry, child] = captures;
  const [entryAuthority, childAuthority] = admissionEvidence.acquisition;
  const noReceipt = async (rejected: typeof change, message: RegExp) => {
    await assert.rejects(changeRecipeActivation(db, rejected), message);
    assert.equal(await findRecipeActivationReceipt(db, rejected), null);
    assert.equal(await pinActiveRecipe(db, fixture.source.id), null);
  };
  await noReceipt(
    {
      ...change,
      target: {
        ...change.target,
        admissionEvidence: { ...admissionEvidence, manifestSha256: "0".repeat(64) },
      },
    },
    /Invalid linked admission selection manifest/,
  );
  await noReceipt(
    {
      ...change,
      target: {
        ...change.target,
        captures: [entry, { ...child, body: child.body + "<!-- forged retained bytes -->" }],
      },
    },
    /Invalid linked admission selection manifest/,
  );
  await noReceipt(
    {
      ...change,
      target: { ...change.target, captures: [entry, { ...child, url: fixture.origin + "/wrong" }] },
    },
    /Invalid linked admission capture authority/,
  );
  await noReceipt(
    {
      ...change,
      target: {
        ...change.target,
        admissionEvidence: {
          ...admissionEvidence,
          acquisition: [entryAuthority, { ...childAuthority, finalUrl: fixture.origin + "/wrong" }],
        },
      },
    },
    /Invalid linked admission capture authority/,
  );
  await assert.rejects(
    changeRecipeActivation(
      db,
      await admissionSelectionInput(fixture, {
        acquisition: [entryAuthority, { ...childAuthority, contentType: "application/json" }],
      }),
    ),
    /Invalid linked admission selection evidence/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: [{ ...entry, body: dates }, child],
    }),
    /requires complete entry and child evidence/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: [entry, { ...child, body: tickets.replace("26-29 Aug 2027", "26-29 Aug 2026") }],
    }),
    /requires complete entry and child evidence/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: [
        entry,
        {
          ...child,
          body: tickets.replace(
            'href="https://seller',
            'aria-disabled="true" href="https://seller',
          ),
        },
      ],
    }),
    /requires complete entry and child evidence/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: [entry, child].map((capture) => ({
        ...capture,
        body: capture.body.replace("26-29", "25-29"),
      })),
    }),
    /needs a verified no-change case/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: fixture.bodies(new Date(Date.now() - 3_600_000).toISOString()),
      expiresAt: new Date(Date.now() - 1_800_000).toISOString(),
    }),
    /selection evidence expired/,
  );
  await noReceipt(
    await admissionSelectionInput(fixture, {
      captures: fixture.bodies(new Date(Date.now() + 1_800_000).toISOString()),
    }),
    /cannot be observed after activation/,
  );

  await db.editionProvenance.create({
    data: {
      editionId: fixture.edition.id,
      field: "ticketStatus",
      url: fixture.childUrl,
      checkedAt: new Date(),
      note: "The retained catalogue proof was superseded",
    },
  });
  await noReceipt(change, /catalogue baseline changed/);
  const withCurrentProvenance = await admissionSelectionInput(fixture);
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "SOLD_OUT" },
  });
  await noReceipt(withCurrentProvenance, /catalogue baseline changed/);
  await noReceipt(await admissionSelectionInput(fixture), /needs a verified no-change case/);
  await db.festivalSource.update({
    where: { id: fixture.source.id },
    data: { followLinkPattern: "/unreviewed-route" },
  });
  await noReceipt(change, /exact direct current source/);
});

test("linked admission registers narrowly, pins version 4, seals exact evidence and stages a review", async (t) => {
  const fixture = await admissionFixture(t);
  const { scope, binding, source, edition, url, childUrl } = fixture;
  const where = { id: source.id };
  await assert.rejects(
    registerRecipeDraft(db, { ...scope, actorId: "missing" }, binding, recipe),
    /administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(db, { ...scope, editionId: "elsewhere" }, binding, recipe),
    /edition/,
  );
  await db.festivalSource.update({ where, data: { fetchUrl: fixture.origin + "/other" } });
  await assert.rejects(fixture.register(), /exact direct current source/);
  await db.festivalSource.update({ where, data: { fetchUrl: null } });
  await db.festivalEdition.update({ where: { id: edition.id }, data: { recordState: "TRACKING" } });
  await assert.rejects(fixture.register(), /exact direct current source/);
  const currentEdition = await db.festivalEdition.update({
    where: { id: edition.id },
    data: { recordState: "CURRENT" },
  });
  await fixture.register();
  const now = new Date();
  await assert.rejects(
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Exercise the protected selection fence",
      target: { revision, captures: fixture.bodies(now.toISOString()) },
    }),
    /requires direct selection evidence/,
  );
  await fixture.selectFixture();

  const legacyLease = await fixture.claim();
  const clock = new Date();
  const manual = await storeRecipeCaptures(
    db,
    { ...scope, revision },
    fixture.bodies(clock.toISOString()),
    { now: clock.toISOString(), expiresAt: new Date(clock.getTime() + 3600000).toISOString() },
    {
      id: legacyLease.pin.attemptId,
      owner: legacyLease.lease.owner,
      updatedAt: legacyLease.lease.updatedAt,
    },
  );
  assert.deepEqual(
    await stageRecipeReview(db, {
      captureId: manual.id,
      sourceCommit: "a".repeat(40),
      actorId: scope.actorId,
    }),
    { status: "blocked", reason: "admissionAcquisitionUnproven" },
  );
  await releaseOwnedSourceLease(db, legacyLease.lease);

  const observed = await fixture.fetchAndStage();
  assert.deepEqual(observed.requests, [url, childUrl]);
  assert.deepEqual(observed.result, { status: "reviewPending" });
  assert.equal(observed.attempt.catalogueContext.version, 4);
  assert.equal(observed.state.reviewPinId, observed.attempt.pin.attemptId);
  assert.equal(observed.state.consecutiveFailures, 0);
  assert(observed.candidate);
  assert.equal(observed.candidate.reviewState, "PENDING");
  assert.equal(observed.candidate.publishable, false);
  assert.deepEqual(observed.candidate.normalized, {});
  const queued = await readRecipeImportEvent(db, observed.attempt.pin.attemptId);
  assert(queued?.profile === "admission");
  assert.equal(queued.candidateId, observed.candidate.id);
  assert.equal(queued.captureId, observed.run.id);
  assert.equal(queued.manifestSha256, observed.run.manifestSha256);
  assert.deepEqual(
    observed.manifest.documents.map(({ acquisition }) => [
      acquisition.requestedUrl,
      acquisition.finalUrl,
    ]),
    [
      [url, url],
      [childUrl, childUrl],
    ],
  );
  const proof = observed.manifest.linkedAdmission;
  assert.equal(proof?.link?.parentDocumentSha256, observed.manifest.documents[0].sha256);
  assert.equal(proof?.link?.form, "rootRelative");
  assert.equal(proof?.link?.targetUrl, childUrl);
  assert.equal(proof?.homepage?.startDate, "2027-08-26");
  assert.equal(proof?.child?.endDate, "2027-08-29");
  assert.equal(proof?.child?.stock, "available");

  const capture = { id: observed.run.id, actorId: scope.actorId };
  const replay = await replayStoredRecipeCaptures(db, capture, new Date().toISOString());
  assert.equal(replay.status, "replayed");
  assert(replay.status === "replayed");
  assert.equal(replay.preview.observations.ordinaryAdmission?.value, "available");
  assert.equal(replay.preview.steps[1].discovery?.targetUrl, childUrl);
  const altered = structuredClone(observed.manifest);
  assert(altered.linkedAdmission?.child);
  altered.linkedAdmission.child.stock = "soldOut";
  const inputs = observed.manifest.documents.map(({ observedAt, url, format }, index) => ({
    url,
    observedAt,
    format,
    body: [home, tickets][index],
  }));
  assert.deepEqual(
    replaySealedRecipe(
      binding,
      recipe,
      sha256Text(JSON.stringify(altered)),
      altered,
      inputs,
      new Date().toISOString(),
    ),
    { status: "invalid" },
  );
  const assertion = { candidateId: observed.candidate.id, actorId: scope.actorId };
  const pending = await inspectStagedRecipeReview(db, assertion);
  assert(pending?.status === "pendingMatch");
  assert.deepEqual(pending.admissionObservation, proof);
  assert.deepEqual(
    await db.$transaction(
      (tx) =>
        lockCompletedRecipeCandidate(tx, {
          ...assertion,
          captureId: observed.run.id,
          manifestSha256: observed.run.manifestSha256,
        }),
      { isolationLevel: "Serializable" },
    ),
    { status: "blocked", reason: "admissionApplicationPending" },
  );
  assert.deepEqual(
    await db.festivalEdition.findUnique({ where: { id: edition.id } }),
    currentEdition,
  );

  await db.importerRecipeActivation.update({
    where: { sourceId: source.id },
    data: { generation: { increment: 1 } },
  });
  const stale = await inspectStagedRecipeReview(db, assertion);
  assert(stale?.status === "pendingBlocked");
  assert.equal(stale.reason, "attemptNotCurrent");
});

test("native admission preserves dates-only, unknown stock, failure and deferral", async (t) => {
  const fixture = await admissionFixture(t);
  await fixture.register();
  await fixture.selectFixture();

  const absent = await fixture.fetchAndStage({ entryHtml: dates });
  assert.deepEqual(absent.requests, [fixture.url]);
  assert.deepEqual(absent.result, { status: "reviewPending" });
  assert.equal(absent.manifest.linkedAdmission?.link?.outcome, "absent");
  assert.equal(absent.manifest.linkedAdmission?.child, undefined);
  assert.equal(absent.state.consecutiveFailures, 0);
  assert(absent.candidate);
  const datesOnly = await inspectStagedRecipeReview(db, {
    candidateId: absent.candidate.id,
    actorId: fixture.scope.actorId,
  });
  assert(datesOnly?.status === "pendingMatch");
  assert.equal(datesOnly.observationPreview.batch.steps.length, 1);

  const unknown = await fixture.fetchAndStage({
    childHtml: tickets.replace("<a href=", '<a aria-disabled="true" href='),
  });
  assert.deepEqual(unknown.result, { status: "reviewPending" });
  assert.equal(unknown.manifest.linkedAdmission?.child?.stock, "unknown");
  const replay = await replayStoredRecipeCaptures(
    db,
    { id: unknown.run.id, actorId: fixture.scope.actorId },
    new Date().toISOString(),
  );
  assert(replay.status === "replayed");
  assert.equal(replay.preview.observations.ordinaryAdmission, undefined);

  const ambiguous = await fixture.fetchAndStage({ entryHtml: home + link });
  assert.deepEqual(ambiguous.requests, [fixture.url]);
  assert.deepEqual(ambiguous.result, { status: "failed", reason: "parser_error" });
  assert.equal(ambiguous.manifest.linkedAdmission?.link?.outcome, "rejected");
  assert.equal(ambiguous.candidate, undefined);
  assert.equal(ambiguous.state.consecutiveFailures, 1);

  const wrongInterval = await fixture.fetchAndStage({
    childHtml: tickets.replace("26-29", "25-29"),
  });
  assert.deepEqual(wrongInterval.requests, [fixture.url, fixture.childUrl]);
  assert.deepEqual(wrongInterval.result, { status: "failed", reason: "parser_error" });
  assert.equal(wrongInterval.manifest.linkedAdmission?.child, undefined);
  assert.equal(wrongInterval.candidate, undefined);

  const noncanonicalInterval = await fixture.fetchAndStage({
    entryHtml: home.replace("26-29", "25-29"),
    childHtml: tickets.replace("26-29", "25-29"),
  });
  assert.deepEqual(noncanonicalInterval.result, { status: "reviewPending" });
  assert.equal(noncanonicalInterval.manifest.linkedAdmission?.child?.startDate, "2027-08-25");
  assert.equal(noncanonicalInterval.candidate?.reviewState, "PENDING");
  assert.equal(noncanonicalInterval.state.consecutiveFailures, 0);

  const wrongDestination = await fixture.fetchAndStage({
    childFinal: fixture.origin + "/elsewhere",
  });
  assert.deepEqual(wrongDestination.result, { status: "failed", reason: "fetch_error" });
  assert.deepEqual(wrongDestination.manifest.acquisitionFailures, [
    { reason: "destinationChanged", stepId: "admission" },
  ]);
  const unavailable = await fixture.fetchAndStage({ childStatus: 503 });
  assert.deepEqual(unavailable.result, { status: "failed", reason: "fetch_error" });
  assert.deepEqual(unavailable.manifest.acquisitionFailures, [
    { reason: "http", status: 503, stepId: "admission" },
  ]);
  assert.equal(unavailable.manifest.linkedAdmission?.link?.outcome, "approved");
  assert.equal(unavailable.candidate, undefined);
  assert.equal(unavailable.state.reviewPinId, null);
  assert.equal(unavailable.state.consecutiveFailures, 2);
  assert(unavailable.state.nextRunAt && unavailable.state.nextRunAt.getTime() > Date.now());
  const deferred = await fixture.fetchAndStage({ pauseAfterEntry: true });
  assert.deepEqual(deferred.requests, [fixture.url]);
  assert.deepEqual(deferred.result, { status: "deferred", reason: "originPaused" });
  assert.equal(deferred.manifest.acquisitionFailures?.[0].reason, "originPaused");
  assert.equal(deferred.state.consecutiveFailures, unavailable.state.consecutiveFailures);
  assert.equal(deferred.state.lastError, unavailable.state.lastError);
  assert.equal(deferred.state.reviewPinId, null);
  assert.equal(deferred.candidate, undefined);
  assert.equal(await readRecipeImportEvent(db, unavailable.attempt.pin.attemptId), null);
});

async function exactAdmissionEvent(
  staged: Awaited<ReturnType<Awaited<ReturnType<typeof admissionFixture>>["fetchAndStage"]>>,
) {
  const queued = await readRecipeImportEvent(db, staged.attempt.pin.attemptId);
  assert(queued?.profile === "admission");
  const { event } = await prepareImportEvent(db, queued);
  assert(validDispatchEvent(event));
  return { event: admissionReviewEvent.parse(event), queued };
}

function installFixtureOperator() {
  return db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
}

test("the exact admission event applies through the operator and replays its stamped receipt", async (t) => {
  const fixture = await admissionFixture(t);
  await installFixtureOperator();
  await fixture.register();
  await fixture.selectFixture();
  await db.notificationPreference.create({
    data: {
      userId: fixture.scope.actorId,
      festivalId: `${fixture.source.festivalSlug}:${fixture.edition.year}`,
      channel: "WEB_PUSH",
      eventType: "TICKETS_ON_SALE",
    },
  });
  const staged = await fixture.fetchAndStage();
  const { event, queued } = await exactAdmissionEvent(staged);
  const inspect = { operation: "inspectAdmissionEvent" as const, actorId: OPERATOR_ID, event };
  await assert.rejects(
    reviewLinkedAdmissionEvent(db, { ...inspect, actorId: fixture.scope.actorId }),
    /require the operator/,
  );
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: true, obsolete: false });
  assert.deepEqual(
    await prepareImportEvent(db, queued, new Date(staged.run.expiresAt.getTime() + 1)),
    {},
  );
  for (const tampered of [
    { ...event, generation: event.generation + 1 },
    { ...event, captureId: randomUUID() },
    { ...event, editionId: "foreign-edition" },
    { ...event, manifestSha256: "1".repeat(64) },
  ]) {
    assert.deepEqual(await verifyDispatchEvent(db, tampered), { ready: false, obsolete: true });
    assert.deepEqual(await reviewLinkedAdmissionEvent(db, { ...inspect, event: tampered }), {
      status: "blocked",
      reason: "eventMismatch",
    });
  }
  const outboxKey = "import-event-recipe-" + event.attemptId;
  await db.operationalState.update({ where: { key: outboxKey }, data: { updatedAt: new Date(0) } });
  const dispatchKey = "import-dispatch-" + event.eventId;
  t.after(() => db.operationalState.deleteMany({ where: { key: dispatchKey } }));
  const sent: unknown[] = [];
  assert.deepEqual(
    await drainImportEvents(
      db,
      async (value) => {
        sent.push(value);
      },
      1,
    ),
    { delivered: 1, failed: 0 },
  );
  assert.deepEqual(sent, [event]);
  const ready = await reviewLinkedAdmissionEvent(db, inspect);
  assert(ready.status === "ready");
  assert.equal(ready.observation.child?.stock, "available");
  assert.equal(ready.products[0].offer?.price, "£120.00");
  assert.deepEqual(ready.changes, [
    { field: "ticketStatus", before: "sold_out", after: "available" },
  ]);
  const approve = {
    operation: "approveAdmissionEvent" as const,
    actorId: OPERATOR_ID,
    event,
    decisionSha256: ready.decisionSha256,
  };
  assert.deepEqual(
    await reviewLinkedAdmissionEvent(db, { ...approve, decisionSha256: "0".repeat(64) }),
    {
      status: "blocked",
      reason: "intentMismatch",
    },
  );
  const receipt = await reviewLinkedAdmissionEvent(db, approve);
  assert(receipt.status === "approved" && receipt.publicationId);
  assert.equal(receipt.decisionSource, "admissionEvent");
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: receipt.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.equal(publication.playlistRefresh, null);
  assert.equal(publication.notificationOutbox.length, 1);
  assert.equal(
    (await db.festivalEdition.findUniqueOrThrow({ where: { id: event.editionId } })).ticketStatus,
    "AVAILABLE",
  );
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
  await purgeExpiredRecipeCaptureBodies(
    db,
    { id: event.captureId, actorId: fixture.scope.actorId },
    staged.run.expiresAt.toISOString(),
  );
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, approve), receipt);
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, inspect), receipt);
  const next = await exactAdmissionEvent(await fixture.fetchAndStage());
  const unchanged = await reviewLinkedAdmissionEvent(db, { ...inspect, event: next.event });
  assert(unchanged.status === "ready");
  assert.deepEqual(unchanged.changes, []);
  const noOp = await reviewLinkedAdmissionEvent(db, {
    ...approve,
    event: next.event,
    decisionSha256: unchanged.decisionSha256,
  });
  assert(noOp.status === "approved");
  assert.equal(noOp.decisionSource, "admissionEvent");
  assert.equal(noOp.publicationId, null);
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    1,
  );
});

test("one durable admission hold stops automatic decisions and preserves administrator review", async (t) => {
  const fixture = await admissionFixture(t);
  await installFixtureOperator();
  await fixture.register();
  await fixture.selectFixture();
  const staged = await fixture.fetchAndStage({ entryHtml: dates });
  const { event } = await exactAdmissionEvent(staged);
  const inspect = { operation: "inspectAdmissionEvent" as const, actorId: OPERATOR_ID, event };
  const ready = await reviewLinkedAdmissionEvent(db, inspect);
  assert(ready.status === "ready");
  assert.equal(ready.observation.link?.outcome, "absent");
  const hold = {
    operation: "holdAdmissionEvent" as const,
    actorId: OPERATOR_ID,
    event,
    decisionSha256: ready.decisionSha256,
  };
  const racing = await Promise.allSettled([
    reviewLinkedAdmissionEvent(db, hold),
    reviewLinkedAdmissionEvent(db, hold),
  ]);
  const receipt = await reviewLinkedAdmissionEvent(db, hold);
  assert(receipt.status === "blocked" && receipt.reason === "evidenceUncertain" && receipt.auditId);
  assert(racing.some(({ status }) => status === "fulfilled"));
  for (const result of racing)
    if (result.status === "fulfilled") assert.deepEqual(result.value, receipt);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: "ingestion.recipe.hold-admission-event", target: event.candidateId },
    }),
    1,
  );
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
  assert.deepEqual(
    await reviewLinkedAdmissionEvent(db, { ...hold, operation: "approveAdmissionEvent" }),
    receipt,
  );
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { id: event.candidateId },
  });
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    0,
  );

  const { approval } = await admissionReview(fixture, staged);
  const manual = await approveLinkedAdmissionReview(db, approval);
  assert(manual.status === "approved");
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, inspect), {
    ...manual,
    decisionSource: "administrator",
  });
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, hold), receipt);
});

test("admission inspection sees a verified rejection that landed after dispatch readiness", async (t) => {
  const fixture = await admissionFixture(t);
  await installFixtureOperator();
  await fixture.register();
  await fixture.selectFixture();
  const staged = await fixture.fetchAndStage();
  const { event } = await exactAdmissionEvent(staged);
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: true, obsolete: false });
  const rejected = await rejectRecipeReview(db, {
    actorId: fixture.scope.actorId,
    candidateId: event.candidateId,
    captureId: event.captureId,
    manifestSha256: event.manifestSha256,
    reason: "insufficientEvidence",
  });
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(
    await reviewLinkedAdmissionEvent(db, {
      operation: "inspectAdmissionEvent",
      actorId: OPERATOR_ID,
      event,
    }),
    { status: "blocked", reason: "candidateRejected" },
  );
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
});

test("the admission operator cannot change known dates or decide a superseded generation", async (t) => {
  const fixture = await admissionFixture(t);
  await installFixtureOperator();
  await fixture.register();
  await fixture.selectFixture();
  const moved = await fixture.fetchAndStage({
    entryHtml: home.replace("26-29", "25-29"),
    childHtml: tickets.replace("26-29", "25-29"),
  });
  const { event } = await exactAdmissionEvent(moved);
  const inspect = { operation: "inspectAdmissionEvent" as const, actorId: OPERATOR_ID, event };
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, inspect), {
    status: "blocked",
    reason: "dateCorrectionConfirmationRequired",
  });
  await db.importerRecipeActivation.update({
    where: { sourceId: fixture.source.id },
    data: { generation: { increment: 1 } },
  });
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });
  assert.deepEqual(await reviewLinkedAdmissionEvent(db, inspect), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    0,
  );
  const current = await exactAdmissionEvent(await fixture.fetchAndStage());
  const retained = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: current.event.captureId },
  });
  await purgeExpiredRecipeCaptureBodies(
    db,
    { id: current.event.captureId, actorId: fixture.scope.actorId },
    retained.expiresAt.toISOString(),
  );
  assert.deepEqual(await verifyDispatchEvent(db, current.event), { ready: false, obsolete: true });
});

type Fixture = Awaited<ReturnType<typeof admissionFixture>>;
type Staged = Awaited<ReturnType<Fixture["fetchAndStage"]>>;

async function admissionReview(fixture: Fixture, staged: Staged) {
  assert(staged.candidate);
  const key = {
    candidateId: staged.candidate.id,
    actorId: fixture.scope.actorId,
    captureId: staged.run.id,
    manifestSha256: staged.run.manifestSha256,
  };
  const plan = await inspectLinkedAdmissionReview(db, key);
  assert(plan.status === "planned", JSON.stringify(plan));
  return { key, plan, approval: { ...key, intent: plan.intent, confirmDateCorrection: false } };
}

test("protected admission publishes status and URL atomically and replays after rollback", async (t) => {
  const fixture = await admissionFixture(t);
  const editionWhere = { id: fixture.edition.id };
  const festivalKey = `${fixture.source.festivalSlug}:${fixture.edition.year}`;
  const oldUrl = fixture.origin + "/previous-tickets";
  await db.festivalEdition.update({
    where: editionWhere,
    data: {
      ticketsUrl: oldUrl,
      sourceUpdatedAt: new Date(0),
    },
  });
  await fixture.register();
  await fixture.selectFixture();
  const staged = await fixture.fetchAndStage();
  const { key, plan, approval } = await admissionReview(fixture, staged);
  assert.deepEqual(
    plan.changes.map(({ field }) => field),
    ["ticketsUrl", "ticketStatus"],
  );
  const alternate = await db.user.create({
    data: {
      email: `${fixture.source.festivalSlug}-second-admin@example.test`,
      role: "ADMIN",
    },
  });
  await db.notificationPreference.create({
    data: {
      userId: alternate.id,
      festivalId: festivalKey,
      channel: "WEB_PUSH",
      eventType: "TICKETS_ON_SALE",
    },
  });

  const oldFacts = () =>
    db.festivalEdition.findUniqueOrThrow({
      where: editionWhere,
      select: { ticketsUrl: true, ticketStatus: true, sourceUpdatedAt: true },
    });
  const publicationCount = () =>
    db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } });
  const counts = await oldFacts();
  const assertUnchanged = async () => {
    assert.deepEqual(await oldFacts(), counts);
    assert.equal(await publicationCount(), 0);
    assert.equal(await db.editionProvenance.count({ where: { editionId: fixture.edition.id } }), 0);
    assert.equal(
      await db.ingestionCandidate
        .findUniqueOrThrow({ where: { id: key.candidateId } })
        .then(({ reviewState }) => reviewState),
      "PENDING",
    );
    assert.equal(
      await db.adminAuditEntry.count({
        where: { target: key.candidateId, action: "ingestion.recipe.approve-linked-admission" },
      }),
      0,
    );
  };

  await db.$executeRaw`CREATE FUNCTION linked_admission_reject_effect() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'injected admission transaction failure'; END; $$`;
  try {
    await db.$executeRaw`CREATE TRIGGER linked_admission_reject_outbox BEFORE INSERT ON "IngestionNotificationOutbox"
      FOR EACH ROW EXECUTE FUNCTION linked_admission_reject_effect()`;
    try {
      await assert.rejects(
        approveLinkedAdmissionReview(db, approval),
        /injected admission transaction failure/,
      );
      await assertUnchanged();
    } finally {
      await db.$executeRaw`DROP TRIGGER linked_admission_reject_outbox ON "IngestionNotificationOutbox"`;
    }
    await db.$executeRaw`CREATE TRIGGER linked_admission_reject_audit BEFORE INSERT ON "AdminAuditEntry"
      FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.approve-linked-admission')
      EXECUTE FUNCTION linked_admission_reject_effect()`;
    try {
      await assert.rejects(
        approveLinkedAdmissionReview(db, approval),
        /injected admission transaction failure/,
      );
      await assertUnchanged();
    } finally {
      await db.$executeRaw`DROP TRIGGER linked_admission_reject_audit ON "AdminAuditEntry"`;
    }
  } finally {
    await db.$executeRaw`DROP FUNCTION linked_admission_reject_effect()`;
  }

  assert.deepEqual(
    await approveLinkedAdmissionReview(db, {
      ...approval,
      intent: { ...approval.intent, decisionSha256: "b".repeat(64) },
    }),
    { status: "blocked", reason: "intentMismatch" },
  );
  const receipt = await approveLinkedAdmissionReview(db, approval);
  assert(receipt.status === "approved" && receipt.publicationId);
  assert.deepEqual(await approveLinkedAdmissionReview(db, approval), receipt);
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: { id: fixture.source.id } }),
    staged.state,
  );
  assert.deepEqual(await approveLinkedAdmissionReview(db, { ...approval, actorId: alternate.id }), {
    status: "blocked",
    reason: "decisionConflict",
  });
  const published = await db.catalogPublication.findUniqueOrThrow({
    where: { id: receipt.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(published.fields, ["ticketsUrl", "ticketStatus"]);
  assert.equal(published.playlistRefresh, null);
  assert.equal(published.notificationOutbox.length, 2);
  assert.deepEqual(await oldFacts(), {
    ticketsUrl: fixture.childUrl,
    ticketStatus: "AVAILABLE",
    sourceUpdatedAt: new Date(plan.observedAt),
  });
  await drainIngestionNotificationOutbox(db);
  await drainIngestionNotificationOutbox(db);
  const events = await db.notificationEvent.findMany({
    where: { festivalId: festivalKey },
    include: { deliveries: true },
  });
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.equal(event.type, "TICKETS_ON_SALE");
    assert.equal(event.deliveries.length, 1);
    assert.equal(event.deliveries[0].userId, alternate.id);
    assert.equal(event.deliveries[0].status, "PENDING");
  }
  await changeRecipeActivation(db, {
    ...fixture.scope,
    expectedGeneration: 1,
    reason: "Exercise recovery after rollback",
    target: null,
  });
  const purged = await purgeExpiredRecipeCaptureBodies(
    db,
    { id: staged.run.id, actorId: key.actorId },
    new Date(staged.run.expiresAt.getTime() + 1).toISOString(),
  );
  assert.equal(purged.count, 2);
  assert.deepEqual(await approveLinkedAdmissionReview(db, approval), receipt);
  const recovered = await inspectLinkedAdmissionReview(db, key);
  assert.equal(recovered.status, "approved");
  if (recovered.status === "approved") assert.deepEqual(recovered.observation, plan.observation);
  const normalRead = await inspectStagedRecipeReview(db, key);
  assert(normalRead.status === "approved" && "admissionChanges" in normalRead);
  assert.deepEqual(normalRead.admissionChanges, plan.changes);
  assert.equal(await publicationCount(), 1);
});

test("admission fills missing dates from a dates-only run and fences a later correction", async (t) => {
  const fixture = await admissionFixture(t);
  const where = { id: fixture.edition.id };
  await db.festivalEdition.update({ where, data: { startDate: null, endDate: null } });
  await fixture.register();
  await fixture.selectFixture();
  const { plan: fill, approval: first } = await admissionReview(
    fixture,
    await fixture.fetchAndStage({ entryHtml: dates }),
  );
  assert.deepEqual(
    fill.changes.map(({ field }) => field),
    ["startDate", "endDate"],
  );
  assert.equal(fill.requiresDateCorrection, false);
  const filled = await approveLinkedAdmissionReview(db, first);
  assert(filled.status === "approved" && filled.publicationId);
  assert.equal((await db.festivalEdition.findUniqueOrThrow({ where })).ticketStatus, "SOLD_OUT");
  const shiftedHome = home.replace("26-29", "27-30");
  const shiftedTickets = tickets.replace("26-29", "27-30");
  const unproven = await fixture.fetchAndStage({ entryHtml: shiftedHome.replace(link, "") });
  assert.deepEqual(unproven.result, { status: "reviewPending" });
  assert(unproven.candidate);
  assert.deepEqual(
    await inspectLinkedAdmissionReview(db, {
      candidateId: unproven.candidate.id,
      actorId: fixture.scope.actorId,
      captureId: unproven.run.id,
      manifestSha256: unproven.run.manifestSha256,
    }),
    { status: "blocked", reason: "admissionDateCorrectionUnproven" },
  );
  assert.equal(unproven.state.consecutiveFailures, 0);
  const next = await fixture.fetchAndStage({ entryHtml: shiftedHome, childHtml: shiftedTickets });
  const { plan, approval } = await admissionReview(fixture, next);
  assert.equal(plan.requiresDateCorrection, true);
  assert.deepEqual(await approveLinkedAdmissionReview(db, approval), {
    status: "blocked",
    reason: "dateCorrectionConfirmationRequired",
  });
  await db.festivalEdition.update({ where, data: { ticketsUrl: fixture.origin + "/manual" } });
  assert.deepEqual(
    await approveLinkedAdmissionReview(db, { ...approval, confirmDateCorrection: true }),
    {
      status: "blocked",
      reason: "catalogueChanged",
    },
  );
  await db.festivalEdition.update({ where, data: { ticketsUrl: fixture.childUrl } });
  const changed = await approveLinkedAdmissionReview(db, {
    ...approval,
    confirmDateCorrection: true,
  });
  assert(changed.status === "approved" && changed.publicationId);
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: changed.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(publication.fields, ["startDate", "endDate", "ticketStatus"]);
  assert.equal(publication.playlistRefresh, null);
  assert(
    publication.notificationOutbox.some(({ dedupeKey }) =>
      dedupeKey.includes(":FESTIVAL_DATE_MOVED:"),
    ),
  );
});

test("admission settles no-op once and a different manual decision blocks a pending intent", async (t) => {
  const fixture = await admissionFixture(t);
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { ticketStatus: "AVAILABLE" },
  });
  await fixture.register();
  await fixture.selectFixture();
  const { approval, plan } = await admissionReview(fixture, await fixture.fetchAndStage());
  assert.deepEqual(plan.changes, []);
  const receipt = await approveLinkedAdmissionReview(db, approval);
  assert(receipt.status === "approved" && receipt.publicationId === null);
  assert.deepEqual(await approveLinkedAdmissionReview(db, approval), receipt);
  const second = await admissionReview(fixture, await fixture.fetchAndStage());
  const rejection = await rejectRecipeReview(db, { ...second.key, reason: "insufficientEvidence" });
  assert.equal(rejection.status, "rejected");
  assert.deepEqual(await approveLinkedAdmissionReview(db, second.approval), {
    status: "blocked",
    reason: "candidateNotPending",
  });
  const stale = await admissionReview(fixture, await fixture.fetchAndStage());
  await changeRecipeActivation(db, {
    ...fixture.scope,
    expectedGeneration: 1,
    reason: "Fence an undecided candidate",
    target: null,
  });
  assert.deepEqual(await approveLinkedAdmissionReview(db, stale.approval), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    0,
  );
});

test("linked admission preserves newer field evidence and stages exactly one sold-out notice", async (t) => {
  const fixture = await admissionFixture(t);
  const editionId = fixture.edition.id;
  await db.festivalEdition.update({
    where: { id: editionId },
    data: { ticketStatus: "AVAILABLE" },
  });
  await fixture.register();
  await fixture.selectFixture();
  const correction = await fixture.fetchAndStage({
    entryHtml: home.replace("26-29", "27-30"),
    childHtml: tickets.replace("26-29", "27-30"),
  });
  const { plan, approval } = await admissionReview(fixture, correction);
  await db.editionProvenance.create({
    data: {
      editionId,
      field: "startDate",
      url: fixture.url,
      checkedAt: new Date(Date.parse(plan.observedAt) + 60_000),
      note: "Later checked date evidence",
    },
  });
  assert.deepEqual(
    await approveLinkedAdmissionReview(db, { ...approval, confirmDateCorrection: true }),
    {
      status: "blocked",
      reason: "admissionFreshnessStale",
    },
  );
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: fixture.source.festivalSlug } }),
    0,
  );

  const soldOut = tickets
    .replace("On sale", "Sold Out")
    .replace("<a href=", '<a aria-disabled="true" href=');
  await db.festivalEdition.update({
    where: { id: editionId },
    data: { ticketsUrl: fixture.origin + "/previous-tickets" },
  });
  const terminal = await admissionReview(
    fixture,
    await fixture.fetchAndStage({ childHtml: soldOut }),
  );
  assert.deepEqual(
    terminal.plan.changes.map(({ field }) => field),
    ["ticketsUrl", "ticketStatus"],
  );
  const approved = await approveLinkedAdmissionReview(db, terminal.approval);
  assert(approved.status === "approved" && approved.publicationId);
  const outbox = await db.ingestionNotificationOutbox.findMany({
    where: { publicationId: approved.publicationId },
  });
  assert.deepEqual(
    outbox.map(({ dedupeKey }) => dedupeKey.split(":").at(-2)),
    ["TICKETS_SOLD_OUT"],
  );
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: approved.publicationId } }),
    0,
  );
});

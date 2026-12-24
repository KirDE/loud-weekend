import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease, releaseOwnedSourceLease } from "../lib/ingestion/lease.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
} from "../lib/ingestion/recipes/activation.ts";
import { pinActiveRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import { verifyArchiveSelection } from "../lib/ingestion/recipes/archive-selection.ts";
import type { ArchiveWatchProof } from "../lib/ingestion/recipes/archive-watch.ts";
import {
  sha256Text,
  type Capture,
  type CaptureAcquisition,
} from "../lib/ingestion/recipes/capture.ts";
import { replayStoredRecipeCaptures } from "../lib/ingestion/recipes/capture-store.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  prepareRecipeImportEvent,
  readRecipeImportEvent,
  type RecipeDispatchEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewArchiveEvent } from "../lib/ingestion/recipes/review-archive-event.ts";
import {
  inspectArchiveCase,
  inspectStagedRecipeReview,
  lockCompletedRecipeCandidate,
} from "../lib/ingestion/recipes/review-preflight.ts";
import { rejectRecipeReview } from "../lib/ingestion/recipes/review-rejection.ts";
import { validateRecipePair } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareRecipeCaptureSet,
  readSealedRecipeManifest,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  archiveFixtureBinding,
  archiveFixtureBodies,
  archiveFixtureRecipe,
  boundedArchiveFixtureRecipe,
  padArchiveFixtureMarker,
} from "./support/recipe-archive-watch.ts";
import {
  mediaArchiveFixtureHome,
  mediaArchiveFixtureRecipe,
} from "./support/recipe-media-archive.ts";
import { reviewedRecapFixtureRecipe } from "./support/recipe-reviewed-recap.ts";
import { missingFactReason, sourceCheckedAt } from "./support/source-check.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const currentFixture = await readFile(archiveFixtureBodies("home"), "utf8");
const englishFixture = await readFile(archiveFixtureBodies("english"), "utf8");
const commit = "1".repeat(40);
const cadenceSeconds = 86400;

async function archiveFixture(t: TestContext, recipe: { revision: number } = archiveFixtureRecipe) {
  // The archived HTML embeds this hostname. Keep random digits out of the edition scan.
  const hostKey = randomUUID().replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]);
  const slug = "recipe-archive-" + hostKey;
  const origin = `https://${slug}.example.test`;
  const url = origin + "/";
  const binding = archiveFixtureBinding(origin);
  const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Archive fixture",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: binding.editionYear,
      status: "TBA",
      completeness: "TBA",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      editionId: edition.id,
      editionYear: edition.year,
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const where = { id: source.id };
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  const dispatchKeys = new Set<string>();
  t.after(() =>
    db.$transaction(async (tx) => {
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin } });
      await tx.operationalState.deleteMany({
        where: {
          OR: [
            { key: "recipe-archive-episode-" + source.id },
            {
              key: { startsWith: "import-event-recipe-" },
              payload: { path: ["sourceId"], equals: source.id },
            },
            { key: { in: [...dispatchKeys] } },
          ],
        },
      });
      await tx.festivalSource.update({ where, data: { enabled: false } });
    }),
  );
  const register = () => registerRecipeDraft(db, scope, binding, recipe);
  const selection = (
    body = currentFixture,
    expectedOutcome: ArchiveWatchProof = {
      outcome: "archive",
      observedYear: 2024,
      recoveredEventBrace: false,
    },
    observedAt = new Date(Date.now() - 1_000),
    expiresAt = new Date(Date.now() + 3_600_000).toISOString(),
  ) => {
    const captures: Capture[] = [
      { format: "html", url, body, observedAt: observedAt.toISOString() },
    ];
    const acquisition: CaptureAcquisition[] = [
      { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
    ];
    const { sha256 } = prepareRecipeCaptureSet(binding, recipe, captures, expiresAt, acquisition);
    return {
      ...scope,
      expectedGeneration: 0,
      reason: "Select the exact verified archive observation fixture",
      target: {
        revision: recipe.revision,
        captures,
        archiveEvidence: {
          version: 1 as const,
          manifestSha256: sha256,
          expiresAt,
          acquisition,
          expectedOutcome,
        },
      },
    };
  };
  const select = (...args: Parameters<typeof selection>) =>
    changeRecipeActivation(db, selection(...args));
  const observe = async (body: string, status = 200, duringFetch?: () => Promise<void>) => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const requests: string[] = [];
    const outcome = await executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: commit },
      () => async (target, options) => {
        assert.equal(target, url);
        assert.equal(options?.redirect, "manual");
        requests.push(target);
        await duringFetch?.();
        const response = new Response(body, { status, headers: { "content-type": "text/html" } });
        Object.defineProperty(response, "url", { value: url });
        return response;
      },
    );
    assert.deepEqual(requests, [url]);
    const stored = await db.ingestionAttempt.findFirstOrThrow({
      where: { festivalSlug: slug },
      orderBy: { endedAt: "desc" },
      include: { candidate: true, recipeCapture: true },
    });
    const state = await db.festivalSource.findUniqueOrThrow({ where });
    return { claim, outcome, stored, state };
  };
  const noEffects = async () => {
    assert.deepEqual(
      await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } }),
      edition,
    );
    assert.equal(await db.catalogPublication.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(await db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }), 0);
    assert.equal(
      await db.notificationEvent.count({ where: { festivalId: `${slug}:${edition.year}` } }),
      0,
    );
  };
  const drain = async (
    attemptId: string,
    send: (event: RecipeDispatchEvent) => Promise<void | "obsolete">,
  ) => {
    await db.operationalState.update({
      where: {
        key: "import-event-recipe-" + attemptId,
        payload: { path: ["sourceId"], equals: source.id },
      },
      data: { updatedAt: new Date(0) },
    });
    return drainImportEvents(
      db,
      async (event) => {
        assert(event.kind === "recipe" && event.sourceId === source.id);
        dispatchKeys.add("import-dispatch-" + event.eventId);
        return send(event);
      },
      1,
    );
  };
  return {
    where,
    register,
    selection,
    select,
    binding,
    scope,
    url,
    observe,
    noEffects,
    edition,
    drain,
  };
}

async function exactArchiveEvent(attemptId: string) {
  const queued = await readRecipeImportEvent(db, attemptId);
  assert(queued?.profile === "archive");
  const { event } = await prepareRecipeImportEvent(db, queued, new Date(), {});
  assert(event?.notice === "review" && event.profile === "archive");
  return event;
}

test("reviewed recap preserves quiet and actionable native attempts with unchanged effects", async (t) => {
  const fixture = await archiveFixture(t, reviewedRecapFixtureRecipe);
  const historical = await readFile(
    new URL("./fixtures/official-markup/mad-cool-archive-home.html", import.meta.url),
    "utf8",
  );
  const archived = historical.replaceAll("https://madcoolfestival.es", new URL(fixture.url).origin);
  const current = archived.replace("</body>", "<h2>Programme &#50;027</h2></body>");
  const reviewedPrevious = {
    outcome: "archive",
    observedYear: 2026,
    recoveredEventBrace: false,
  } as const;
  await fixture.register();
  await fixture.select(archived, reviewedPrevious);
  const quiet = await fixture.observe(archived);
  assert.deepEqual(quiet.outcome, { status: "unchanged" });
  assert.equal(quiet.stored.candidate, null);
  assert(quiet.stored.recipeCapture);
  assert.deepEqual(
    (quiet.stored.recipeCapture.manifest as { archiveWatch: ArchiveWatchProof }).archiveWatch,
    reviewedPrevious,
  );
  const reviewing = await fixture.observe(current);
  assert.deepEqual(reviewing.outcome, { status: "reviewPending" });
  assert.equal(reviewing.stored.candidate?.reviewState, "PENDING");
  assert.deepEqual(reviewing.stored.candidate?.normalized, {});
  const queued = await exactArchiveEvent(reviewing.claim.pin.attemptId);
  assert.equal(queued.candidateId, reviewing.stored.candidate?.id);
  assert.equal(queued.attemptId, reviewing.claim.pin.attemptId);
  assert(reviewing.stored.recipeCapture);
  assert.deepEqual(
    (reviewing.stored.recipeCapture.manifest as { archiveWatch: ArchiveWatchProof }).archiveWatch,
    { outcome: "review", reason: "currentOrFutureMarker" },
  );
  assert.equal(reviewing.state.cadenceSeconds, cadenceSeconds);
  await fixture.noEffects();
});

test("archive selection preserves native cadence, exact receipts, and live lease fencing", async (t) => {
  const fixture = await archiveFixture(t);
  const { where, scope, url } = fixture;
  await db.festivalSource.update({ where, data: { fetchUrl: url + "alternate" } });
  await assert.rejects(fixture.register(), /exact direct current manual source/);
  await db.festivalSource.update({ where, data: { fetchUrl: null } });
  await fixture.register();
  const change = fixture.selection();
  // A worker of the previous release may still hold a lease without a recipe pin.
  const owner = randomUUID();
  await db.festivalSource.update({
    where,
    data: { leaseOwner: owner, leaseExpiresAt: new Date(Date.now() + 120_000) },
  });
  await assert.rejects(changeRecipeActivation(db, change), /live legacy lease/);
  assert.equal(await pinActiveRecipe(db, scope.sourceId), null);
  assert.equal(await findRecipeActivationReceipt(db, change), null);
  assert.equal(await releaseOwnedSourceLease(db, { ...where, owner }), true);
  const before = await db.festivalSource.update({
    where,
    data: {
      nextRunAt: new Date(Date.now() + cadenceSeconds * 1_000),
      lastAttemptAt: new Date(Date.now() - 3_600_000),
      httpEtag: '"before-selection"',
    },
  });
  const selected = await changeRecipeActivation(db, change);
  assert.equal(selected.generation, 1);
  assert.equal((await pinActiveRecipe(db, scope.sourceId))?.revision, 1);
  const after = await db.festivalSource.findUniqueOrThrow({ where });
  assert(after.legacyReviewAfter);
  assert.deepEqual({ ...after, legacyReviewAfter: before.legacyReviewAfter }, before);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: scope.sourceId } }), 0);
  assert.equal(
    await db.operationalState.count({
      where: {
        OR: [
          { key: "recipe-archive-episode-" + scope.sourceId },
          {
            key: { startsWith: "import-event-recipe-" },
            payload: { path: ["sourceId"], equals: scope.sourceId },
          },
        ],
      },
    }),
    0,
  );
  assert.equal(await claimRecipeSourceLease(db, { ...scope, owner, ttlMs: 120_000 }), null);
  await fixture.noEffects();

  const receipt = await findRecipeActivationReceipt(db, change);
  assert(receipt);
  assert.equal(receipt.generation, 1);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.deepEqual((audit.afterValue as { archiveProof: unknown }).archiveProof, {
    version: 1,
    manifestSha256: change.target.archiveEvidence.manifestSha256,
    expiresAt: change.target.archiveEvidence.expiresAt,
    observation: change.target.archiveEvidence.expectedOutcome,
  });
  assert(!JSON.stringify(audit.afterValue).includes(currentFixture));
  assert.equal(
    await findRecipeActivationReceipt(db, {
      ...change,
      target: { revision: 1, captures: change.target.captures },
    }),
    null,
  );
  const rollback = {
    ...scope,
    expectedGeneration: 1,
    reason: "Restore the prior manual route",
    target: null,
  };
  assert.equal((await changeRecipeActivation(db, rollback)).generation, 2);
  assert.equal(await pinActiveRecipe(db, scope.sourceId), null);
  assert.deepEqual(await findRecipeActivationReceipt(db, change), receipt);
  const rolledBack = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual({ ...rolledBack, legacyReviewAfter: before.legacyReviewAfter }, before);
  const expiresAt = change.target.archiveEvidence.expiresAt;
  assert.deepEqual(
    verifyArchiveSelection(
      validateRecipePair(fixture.binding, archiveFixtureRecipe),
      change.target.captures,
      change.target.archiveEvidence,
      expiresAt,
    ),
    { status: "blocked", reason: "Archive selection evidence expired" },
  );
  await assert.rejects(changeRecipeActivation(db, change), /activation has changed/);
});

test("archive selection fails closed on unreviewed, stale, or mismatched direct proof", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  const change = fixture.selection();
  const { captures, archiveEvidence } = change.target;
  const [capture] = captures;
  const [authority] = archiveEvidence.acquisition;
  const noReceipt = async (
    target: Parameters<typeof changeRecipeActivation>[1]["target"],
    message: RegExp,
  ) => {
    const attempt = { ...change, target };
    await assert.rejects(changeRecipeActivation(db, attempt), message);
    assert.equal(await pinActiveRecipe(db, fixture.scope.sourceId), null);
    assert.equal(await findRecipeActivationReceipt(db, attempt), null);
  };
  await noReceipt({ revision: 1, captures }, /requires direct selection evidence/);
  await noReceipt({ ...change.target, captures: [] }, /requires one non-empty direct capture/);
  await noReceipt(
    { ...change.target, archiveEvidence: { ...archiveEvidence, manifestSha256: "0".repeat(64) } },
    /Invalid archive selection manifest/,
  );
  await noReceipt(
    { ...change.target, captures: [{ ...capture, url: "https://foreign.example.test/" }] },
    /Invalid archive selection capture authority/,
  );
  await noReceipt(
    {
      ...change.target,
      archiveEvidence: {
        ...archiveEvidence,
        acquisition: [{ ...authority, finalUrl: fixture.url + "different-route" }],
      },
    },
    /Invalid archive selection capture authority/,
  );
  await assert.rejects(
    changeRecipeActivation(db, {
      ...change,
      target: {
        ...change.target,
        archiveEvidence: {
          ...archiveEvidence,
          acquisition: [{ ...authority, status: 404 as 200 }],
        },
      },
    }),
    /Invalid archive selection evidence/,
  );
  const uncertain = { outcome: "review", reason: "heroUnproven" } as const;
  await noReceipt(
    fixture.selection("   ", uncertain).target,
    /requires one non-empty direct capture/,
  );
  await noReceipt(
    fixture.selection(currentFixture, uncertain).target,
    /differs from the reviewed outcome/,
  );
  await noReceipt(
    fixture.selection(englishFixture, {
      outcome: "archive",
      observedYear: 2024,
      recoveredEventBrace: false,
    }).target,
    /differs from the reviewed outcome/,
  );
  const now = Date.now();
  await noReceipt(
    fixture.selection(
      currentFixture,
      undefined,
      new Date(now - 60_000),
      new Date(now - 1).toISOString(),
    ).target,
    /selection evidence expired/,
  );
  await noReceipt(
    fixture.selection(currentFixture, undefined, new Date(now + 600_000)).target,
    /cannot be observed after activation/,
  );
  await noReceipt(
    fixture.selection(currentFixture, undefined, new Date(now - 8 * cadenceSeconds * 1_000)).target,
    /capture exceeds retention/,
  );
  await db.festivalSource.update({ where: fixture.where, data: { parserKey: "json_ld_event" } });
  await noReceipt(change.target, /exact direct current manual source/);
  await db.festivalSource.update({
    where: fixture.where,
    data: { parserKey: "manual_review", enabled: false },
  });
  await noReceipt(change.target, /source is not active/);
  await db.festivalSource.update({ where: fixture.where, data: { enabled: true } });
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { recordState: "ARCHIVED" },
  });
  await noReceipt(change.target, /does not match the registered source and edition/);
});

test("native known archives acknowledge daily success without candidates or review events", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select();
  for (const [body, year] of [
    [currentFixture, 2024],
    [englishFixture, 2024],
    [currentFixture.replaceAll("2024", "2026"), 2026],
  ] as const) {
    const observed = await fixture.observe(body);
    assert.deepEqual(observed.outcome, { status: "unchanged" });
    assert.equal(observed.stored.status, "UNCHANGED");
    assert.equal(observed.stored.httpStatus, 200);
    assert.equal(observed.stored.candidate, null);
    assert.equal(observed.state.reviewPinId, null);
    assert.equal(observed.state.lastSuccessAt?.getTime(), observed.stored.endedAt.getTime());
    assert.equal(
      observed.state.nextRunAt?.getTime(),
      observed.stored.endedAt.getTime() + cadenceSeconds * 1000,
    );
    assert.equal(observed.state.consecutiveFailures, 0);
    assert.equal(await readRecipeImportEvent(db, observed.claim.pin.attemptId), null);
    const { recipeCapture } = observed.stored;
    assert(recipeCapture);
    const manifest = readSealedRecipeManifest(recipeCapture.manifest, recipeCapture.manifestSha256);
    assert(manifest?.version === 2 && manifest.archiveWatch?.outcome === "archive");
    assert.equal(manifest.archiveWatch.observedYear, year);
    const state = await db.ingestionSourceState.findUniqueOrThrow({
      where: { festivalSlug: observed.stored.festivalSlug },
    });
    assert.equal(state.lastAttemptId, observed.stored.id);
    const audit = await db.adminAuditEntry.findFirstOrThrow({
      where: { target: observed.stored.id, action: "ingestion.recipe.acknowledge-archive" },
    });
    assert.equal(audit.actorId, null);
  }
  assert.equal(await sourceCheckedAt(db, fixture.scope.editionId), null);
  assert.equal(await missingFactReason(db, fixture.scope.editionId), "otherEditionRead");
  await fixture.noEffects();
});

test("native archive entry retains large exact bodies under the sealed database bound", async (t) => {
  const fixture = await archiveFixture(t, boundedArchiveFixtureRecipe);
  await fixture.register();
  const body = padArchiveFixtureMarker(currentFixture, 570 * 1024);
  const expectedBody = Buffer.from(body, "utf8");
  const change = fixture.selection(body);
  const selected = await changeRecipeActivation(db, change);
  const receipt = await findRecipeActivationReceipt(db, change);
  assert(receipt);

  const observed = await fixture.observe(body);
  assert.deepEqual(observed.outcome, { status: "unchanged" });
  assert.equal(observed.stored.candidate, null);
  assert.equal(await readRecipeImportEvent(db, observed.claim.pin.attemptId), null);
  assert.equal(
    observed.state.nextRunAt?.getTime(),
    observed.stored.endedAt.getTime() + cadenceSeconds * 1_000,
  );
  const capture = observed.stored.recipeCapture;
  assert(capture);
  const runId = capture.id;
  const position = 0;
  const key = { runId_position: { runId, position } };
  const saved = await db.importerRecipeCaptureBody.findUniqueOrThrow({ where: key });
  assert.deepEqual(Buffer.from(saved.body), expectedBody);
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  assert(manifest?.version === 2);
  assert.equal(manifest.documents[0].bytes, expectedBody.byteLength);
  assert.equal(manifest.documents[0].sha256, sha256Text(body));
  assert.equal(manifest.documents[0].maxBytes, 1024 * 1024);

  const { actorId } = fixture.scope;
  await changeRecipeActivation(db, {
    ...fixture.scope,
    expectedGeneration: selected.generation,
    reason: "Return the archive source to the previous native route",
    target: null,
  });
  assert.deepEqual(await findRecipeActivationReceipt(db, change), receipt);
  const replayed = await replayStoredRecipeCaptures(
    db,
    { id: runId, actorId },
    new Date().toISOString(),
  );
  assert(replayed.status === "replayed");
  assert.deepEqual(replayed.preview.archiveWatch, change.target.archiveEvidence.expectedOutcome);
  assert.deepEqual(
    await replayStoredRecipeCaptures(db, { id: runId, actorId }, capture.expiresAt.toISOString()),
    { status: "unavailable", reason: "expired" },
  );
  await fixture.noEffects();

  await assert.rejects(
    db.importerRecipeCaptureBody.create({ data: { runId, position: 1, body: expectedBody } }),
    /Oversized recipe capture requires its exact sealed archive entry/,
  );
  await db.importerRecipeCaptureBody.delete({ where: key });
  const altered = Buffer.from(expectedBody);
  altered[0] ^= 1;
  await assert.rejects(
    db.importerRecipeCaptureBody.create({ data: { runId, position, body: altered } }),
    /Oversized recipe capture requires its exact sealed archive entry/,
  );

  const legacyBound = await archiveFixture(t);
  await legacyBound.register();
  await legacyBound.select();
  const ordinary = await legacyBound.observe(currentFixture);
  assert(ordinary.stored.recipeCapture);
  const ordinaryRun = ordinary.stored.recipeCapture.id;
  await db.importerRecipeCaptureBody.delete({
    where: { runId_position: { runId: ordinaryRun, position } },
  });
  await assert.rejects(
    db.importerRecipeCaptureBody.create({
      data: { runId: ordinaryRun, position, body: expectedBody },
    }),
    /Oversized recipe capture requires its exact sealed archive entry/,
  );
});

test("protected media archive selection preserves cadence, quiet checks, exact holds and rollback", async (t) => {
  const fixture = await archiveFixture(t, mediaArchiveFixtureRecipe);
  const { where, scope, url } = fixture;
  const { html, firstNews } = mediaArchiveFixtureHome(url);
  const ambiguous = html.replace(firstNews, "<h3>New undated announcement</h3>");
  const archive = { outcome: "archive", observedYear: 2026, recoveredEventBrace: false } as const;
  const review = { outcome: "review", reason: "newsEditionUnproven" } as const;
  const before = await db.festivalSource.update({
    where,
    data: {
      nextRunAt: new Date(Date.now() + cadenceSeconds * 1_000),
      httpEtag: '"media-archive-fixture"',
      lastAttemptAt: new Date(Date.now() - 3_600_000),
    },
  });
  await fixture.register();
  await assert.rejects(fixture.select(html, review), /differs from the reviewed outcome/);
  assert.equal(await pinActiveRecipe(db, scope.sourceId), null);
  const intent = fixture.selection(html, archive);
  assert.equal((await changeRecipeActivation(db, intent)).generation, 1);
  const receipt = await findRecipeActivationReceipt(db, intent);
  assert(receipt);
  assert.equal((await pinActiveRecipe(db, scope.sourceId))?.revision, 1);
  const selected = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual({ ...selected, legacyReviewAfter: before.legacyReviewAfter }, before);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: scope.sourceId } }), 0);

  const quiet = await fixture.observe(html);
  assert.deepEqual(quiet.outcome, { status: "unchanged" });
  assert.equal(quiet.stored.status, "UNCHANGED");
  assert.equal(quiet.stored.httpStatus, 200);
  assert.equal(quiet.stored.candidate, null);
  const capture = quiet.stored.recipeCapture;
  assert(capture);
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  assert(manifest?.version === 2);
  assert.deepEqual(manifest.archiveWatch, archive);
  assert.equal(await readRecipeImportEvent(db, quiet.claim.pin.attemptId), null);
  const acknowledgement = await db.adminAuditEntry.findFirst({
    where: { target: quiet.stored.id, action: "ingestion.recipe.acknowledge-archive" },
  });
  assert(acknowledgement);
  assert.equal(
    quiet.state.nextRunAt?.getTime(),
    quiet.stored.endedAt.getTime() + cadenceSeconds * 1000,
  );

  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  const pending = await fixture.observe(ambiguous);
  assert.deepEqual(pending.outcome, { status: "reviewPending" });
  assert.equal(pending.stored.status, "REVIEW");
  assert.equal(pending.state.consecutiveFailures, 0);
  assert(pending.state.lastSuccessAt);
  assert.deepEqual(pending.state.lastSuccessAt, pending.state.lastAttemptAt);
  assert.equal(
    pending.state.nextRunAt?.getTime(),
    pending.state.lastSuccessAt.getTime() + cadenceSeconds * 1000,
  );
  assert.deepEqual(pending.stored.candidate?.normalized, {});
  assert.equal(pending.stored.candidate?.publishable, false);
  const event = await exactArchiveEvent(pending.claim.pin.attemptId);
  const reference = { sourceId: event.sourceId, eventId: event.eventId };
  const inspect = {
    operation: "inspectArchiveEvent",
    case: reference,
    actorId: OPERATOR_ID,
  } as const;
  const proof = await reviewArchiveEvent(db, inspect);
  assert(proof.status === "ready");
  assert.equal(proof.reason, review.reason);
  assert.equal(proof.candidateId, pending.stored.candidate?.id);
  const hold = {
    ...inspect,
    operation: "holdArchiveEvent",
    proofSha256: proof.proofSha256,
  } as const;
  const held = await reviewArchiveEvent(db, hold);
  assert(held.status === "held");
  assert.deepEqual(await reviewArchiveEvent(db, hold), held);
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: false, obsolete: true });

  const same = await fixture.observe(ambiguous);
  const repeated = await readRecipeImportEvent(db, same.claim.pin.attemptId);
  assert(repeated?.profile === "archive");
  assert.deepEqual(await prepareRecipeImportEvent(db, repeated, new Date(), {}), {
    reason: "review_closed",
  });
  assert.equal(same.stored.candidate?.reviewState, "PENDING");
  const failed = await fixture.observe("Not found", 404);
  assert.deepEqual(failed.outcome, { status: "failed", reason: "fetch_error" });
  assert.equal(failed.stored.status, "FAILED");
  assert.equal(failed.stored.httpStatus, 404);
  assert.equal(failed.state.consecutiveFailures, 1);
  assert.deepEqual(failed.state.lastSuccessAt, same.state.lastSuccessAt);
  assert(failed.state.lastAttemptAt);
  assert.equal(failed.state.nextRunAt?.getTime(), failed.state.lastAttemptAt.getTime() + 3600_000);
  assert.equal(failed.stored.candidate, null);
  assert.equal(await readRecipeImportEvent(db, failed.claim.pin.attemptId), null);

  const rollback = {
    ...scope,
    expectedGeneration: 1,
    reason: "Restore manual observation",
    target: null,
  };
  assert.equal((await changeRecipeActivation(db, rollback)).generation, 2);
  assert.equal(await pinActiveRecipe(db, scope.sourceId), null);
  assert.deepEqual(await findRecipeActivationReceipt(db, intent), receipt);
  const rollbackReceipt = await findRecipeActivationReceipt(db, rollback);
  assert(rollbackReceipt);
  assert.equal(rollbackReceipt.generation, 2);
  const restored = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual(
    { ...restored, legacyReviewAfter: failed.state.legacyReviewAfter },
    failed.state,
  );
  await fixture.noEffects();
});

test("ambiguous 200 stays healthy for exact protected disposition while 404 keeps native backoff", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select(currentFixture.replaceAll("2024", "2027"), {
    outcome: "review",
    reason: "currentOrFutureMarker",
  });
  for (const [body, reason] of [
    [currentFixture.replaceAll("2024", "2027"), "currentOrFutureMarker"],
    [currentFixture.replaceAll("2024", "2028"), "currentOrFutureMarker"],
    ["<main>Current format unavailable</main>", "heroUnproven"],
    [
      currentFixture.replace('"name": "FULL FORCE Festival"', '"name": "Unrelated Festival"'),
      "structuredEditionUnproven",
    ],
    [currentFixture.replace('id="__NEXT_DATA__"', 'id="unknown"'), "embeddedEditionUnproven"],
    [currentFixture.replace("21. - 23. Juni 2024", "21. - 23. Juni 2025"), "editionYearsDisagree"],
    [
      currentFixture.replace("</body>", "<h2>Full Force &#50;027 first artists</h2></body>"),
      "currentOrFutureMarker",
    ],
    [
      currentFixture.replace("</body>", "<h2>Full Force 20&#x32;7 first artists</h2></body>"),
      "currentOrFutureMarker",
    ],
    [
      currentFixture.replace(
        /<script\b[^>]*id="__NEXT_DATA__"[^>]*>[\s\S]*?<\/script>/,
        (marker) => "<template>" + marker + "</template>",
      ),
      "embeddedEditionUnproven",
    ],
    [
      currentFixture.replace(
        /<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/,
        (marker) => "<template>" + marker + "</template>",
      ),
      "structuredEditionUnproven",
    ],
  ]) {
    const observed = await fixture.observe(body);
    assert.deepEqual(observed.outcome, { status: "reviewPending" });
    assert.equal(observed.state.lastSuccessAt?.getTime(), observed.state.lastAttemptAt?.getTime());
    assert.equal(
      observed.state.nextRunAt?.getTime(),
      observed.state.lastSuccessAt!.getTime() + cadenceSeconds * 1000,
    );
    assert.equal(observed.state.consecutiveFailures, 0);
    assert.equal(observed.stored.status, "REVIEW");
    assert.equal(observed.stored.candidate?.reviewState, "PENDING");
    assert.equal(observed.stored.candidate?.publishable, false);
    assert.deepEqual(observed.stored.candidate?.normalized, {});
    assert(observed.stored.candidate && observed.stored.recipeCapture);
    const decision = {
      candidateId: observed.stored.candidate.id,
      actorId: fixture.scope.actorId,
      captureId: observed.stored.recipeCapture.id,
      manifestSha256: observed.stored.recipeCapture.manifestSha256,
      reason: "insufficientEvidence" as const,
    };
    const inspected = await inspectStagedRecipeReview(db, decision);
    assert(inspected.status === "pendingMatch");
    assert.deepEqual(inspected.archiveWatch, { outcome: "review", reason });
    const saved = await readRecipeImportEvent(db, observed.claim.pin.attemptId);
    assert(saved?.profile === "archive" && saved.notice === "review");
    assert.equal(saved.candidateId, decision.candidateId);
    const ready = await prepareRecipeImportEvent(db, saved, new Date(), {});
    assert(ready.event?.kind === "recipe" && ready.event.profile === "archive");
    assert.deepEqual(
      await prepareRecipeImportEvent(db, saved, new Date(), { dispatchId: ready.event.eventId }),
      ready,
    );
    assert.deepEqual(
      await prepareRecipeImportEvent(db, saved, new Date(), { dispatchId: "2".repeat(64) }),
      { reason: "superseded" },
    );
    assert.deepEqual(
      await db.$transaction((tx) => lockCompletedRecipeCandidate(tx, decision), {
        isolationLevel: "Serializable",
      }),
      { status: "blocked", reason: "archiveObservationOnly" },
    );
    assert.deepEqual(
      await rejectRecipeReview(db, { ...decision, manifestSha256: "1".repeat(64) }),
      {
        status: "blocked",
        reason: "captureMismatch",
      },
    );
    const rejected = await rejectRecipeReview(db, decision);
    assert.equal(rejected.status, "rejected");
    assert.deepEqual(await rejectRecipeReview(db, decision), rejected);
    assert.equal((await inspectStagedRecipeReview(db, decision)).status, "rejected");
    assert.deepEqual(await prepareRecipeImportEvent(db, saved, new Date(), {}), {
      reason: "review_closed",
    });
  }
  const privateState = await db.festivalSource.findUniqueOrThrow({ where: fixture.where });
  const failed = await fixture.observe("Not found", 404);
  assert.deepEqual(failed.outcome, { status: "failed", reason: "fetch_error" });
  assert.equal(failed.stored.status, "FAILED");
  assert.equal(failed.stored.httpStatus, 404);
  assert.equal(failed.stored.candidate, null);
  assert.equal(failed.state.consecutiveFailures, 1);
  assert.deepEqual(failed.state.lastSuccessAt, privateState.lastSuccessAt);
  assert.equal(failed.state.nextRunAt?.getTime(), failed.state.lastAttemptAt!.getTime() + 3600_000);
  assert.equal(await readRecipeImportEvent(db, failed.claim.pin.attemptId), null);
  await fixture.noEffects();
});

test("unrelated catalogue edits cannot turn a successful archive check or handoff into a failure", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select();
  const where = { id: fixture.edition.id };
  const confirmed = await fixture.observe(currentFixture, 200, async () => {
    await db.festivalEdition.update({ where, data: { ticketStatus: "AVAILABLE" } });
  });
  assert.deepEqual(confirmed.outcome, { status: "unchanged" });
  const pending = await fixture.observe(
    "<main>Current format unavailable</main>",
    200,
    async () => {
      await db.festivalEdition.update({ where, data: { ticketStatus: "SOLD_OUT" } });
    },
  );
  assert.deepEqual(pending.outcome, { status: "reviewPending" });
  assert.equal(pending.state.consecutiveFailures, 0);
  const saved = await readRecipeImportEvent(db, pending.claim.pin.attemptId);
  assert(saved);
  const ready = await prepareRecipeImportEvent(db, saved, new Date(), {});
  assert.equal(ready.event?.profile, "archive");
  const catalogue = await db.festivalEdition.findUniqueOrThrow({ where });
  assert.equal(catalogue.ticketStatus, "SOLD_OUT");
  assert.deepEqual(catalogue.sourceUpdatedAt, fixture.edition.sourceUpdatedAt);
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: pending.stored.festivalSlug } }),
    0,
  );
});

test("one archive notice follows identical evidence to its latest exact candidate and terminal receipt", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select();
  const body = "<main>Current format unavailable</main>";
  const first = await fixture.observe(body);
  const notice = await exactArchiveEvent(first.claim.pin.attemptId);
  const key = {
    sourceId: notice.sourceId,
    eventId: notice.eventId,
    actorId: fixture.scope.actorId,
  };
  const firstCase = await inspectArchiveCase(db, key);
  assert(firstCase.status === "pendingMatch");
  assert.equal(firstCase.candidateId, notice.candidateId);
  const reader = await db.user.create({
    data: { email: `${randomUUID()}@example.test`, role: "USER" },
  });
  await assert.rejects(inspectArchiveCase(db, { ...key, actorId: reader.id }), /administrator/);
  assert.deepEqual(await inspectArchiveCase(db, { ...key, eventId: "7".repeat(64) }), {
    status: "notFound",
  });
  assert.deepEqual(await inspectArchiveCase(db, { ...key, sourceId: randomUUID() }), {
    status: "notFound",
  });

  const sent: RecipeDispatchEvent[] = [];
  const send = async (value: RecipeDispatchEvent) => {
    sent.push(value);
  };
  assert.deepEqual(await fixture.drain(notice.attemptId, send), { delivered: 1, failed: 0 });
  const same = await fixture.observe(body, 200, async () => {
    assert.deepEqual(await inspectArchiveCase(db, key), {
      status: "pendingBlocked",
      reason: "attemptNotCurrent",
    });
  });
  const current = await exactArchiveEvent(same.claim.pin.attemptId);
  assert.equal(current.eventId, notice.eventId);
  assert.notEqual(current.candidateId, notice.candidateId);
  assert.deepEqual(await verifyDispatchEvent(db, notice), { ready: false, obsolete: true });
  assert.deepEqual(await verifyDispatchEvent(db, current), { ready: true, obsolete: false });
  assert.deepEqual(await fixture.drain(current.attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { already_sent: 1 },
  });
  assert.deepEqual(sent, [notice]);
  const latest = await inspectArchiveCase(db, key);
  assert(latest.status === "pendingMatch");
  assert.equal(latest.candidateId, current.candidateId);
  assert.equal(latest.captureId, same.stored.recipeCapture?.id);
  assert.notEqual(latest.manifestSha256, firstCase.manifestSha256);
  const oldDecision = {
    candidateId: firstCase.candidateId,
    actorId: key.actorId,
    captureId: firstCase.captureId,
    manifestSha256: firstCase.manifestSha256,
    reason: "insufficientEvidence" as const,
  };
  assert.deepEqual(await rejectRecipeReview(db, oldDecision), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  const decision = {
    ...oldDecision,
    candidateId: latest.candidateId,
    captureId: latest.captureId,
    manifestSha256: latest.manifestSha256,
  };
  const receipt = await rejectRecipeReview(db, decision);
  assert(receipt.status === "rejected");
  assert.equal(
    (await db.importerRecipeCaptureBody.deleteMany({ where: { runId: latest.captureId } })).count,
    1,
  );
  const rejected = await inspectArchiveCase(db, key);
  assert(rejected.status === "rejected");
  assert.equal(rejected.auditId, receipt.auditId);
  const failed = await fixture.observe("Not found", 404);
  assert.deepEqual(failed.outcome, { status: "failed", reason: "fetch_error" });
  assert.deepEqual(await inspectArchiveCase(db, key), rejected);
  const repeated = await fixture.observe(body, 200, async () => {
    assert.deepEqual(await inspectArchiveCase(db, key), rejected);
  });
  assert.deepEqual(repeated.outcome, { status: "reviewSettled" });
  assert.equal(repeated.stored.status, "REVIEW");
  assert.equal(repeated.stored.candidate, null);
  assert.equal(repeated.state.reviewPinId, null);
  assert.equal(repeated.state.consecutiveFailures, 0);
  assert.equal(
    repeated.state.nextRunAt?.getTime(),
    repeated.state.lastSuccessAt!.getTime() + cadenceSeconds * 1000,
  );
  assert.equal(await readRecipeImportEvent(db, repeated.claim.pin.attemptId), null);
  assert.deepEqual(await inspectArchiveCase(db, key), rejected);
  assert.deepEqual(await rejectRecipeReview(db, decision), receipt);
  const reuseAudit = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: "ingestion.recipe.reuse-archive-rejection", target: repeated.stored.id },
  });
  const auditMetadata = reuseAudit.metadata as { archiveRejection: unknown };
  assert.deepEqual(auditMetadata.archiveRejection, {
    eventId: key.eventId,
    candidateId: latest.candidateId,
    auditId: receipt.auditId,
  });

  const changed = await fixture.observe(body.replace("unavailable", "unknown"));
  const changedNotice = await exactArchiveEvent(changed.claim.pin.attemptId);
  assert.notEqual(changedNotice.eventId, notice.eventId);
  assert.deepEqual(await inspectArchiveCase(db, key), { status: "notFound" });
  const reopened = await fixture.observe(body);
  const reopenedNotice = await exactArchiveEvent(reopened.claim.pin.attemptId);
  assert.notEqual(reopenedNotice.eventId, notice.eventId);
  assert.notEqual(reopenedNotice.eventId, changedNotice.eventId);

  const quiet = await fixture.observe(currentFixture);
  assert.deepEqual(quiet.outcome, { status: "unchanged" });
  assert.deepEqual(await inspectArchiveCase(db, { ...key, eventId: reopenedNotice.eventId }), {
    status: "notFound",
  });
  const postQuiet = await fixture.observe(body);
  const postQuietNotice = await exactArchiveEvent(postQuiet.claim.pin.attemptId);
  assert.notEqual(postQuietNotice.eventId, reopenedNotice.eventId);
  await changeRecipeActivation(db, {
    ...fixture.scope,
    expectedGeneration: 1,
    target: null,
    reason: "Retire the exact fixture selection",
  });
  assert.deepEqual(await inspectArchiveCase(db, { ...key, eventId: postQuietNotice.eventId }), {
    status: "notFound",
  });
  assert.deepEqual(await rejectRecipeReview(db, decision), receipt);
  // The actual selector remains gated. Simulate a new generation only in this fixture.
  await db.importerRecipeActivation.update({
    where: { sourceId: fixture.scope.sourceId, generation: 2 },
    data: { revision: 1, generation: 3 },
  });
  const afterRollback = await fixture.observe(body);
  const newGeneration = await exactArchiveEvent(afterRollback.claim.pin.attemptId);
  assert.notEqual(newGeneration.eventId, postQuietNotice.eventId);
  await fixture.noEffects();
});

test("an archive case recovers a delayed or ambiguous handoff after a native fetch failure", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select();
  const body = "<main>Unknown archive page</main>";
  const first = await fixture.observe(body);
  const firstNotice = await exactArchiveEvent(first.claim.pin.attemptId);
  const key = {
    sourceId: firstNotice.sourceId,
    eventId: firstNotice.eventId,
    actorId: fixture.scope.actorId,
  };
  let submissions = 0;
  const acceptedByGateway = new Set<string>();
  const send = async (value: RecipeDispatchEvent) => {
    submissions++;
    acceptedByGateway.add(value.eventId);
    if (submissions === 1) throw new Error("Gateway acknowledgement lost after acceptance");
  };
  assert.deepEqual(await fixture.drain(firstNotice.attemptId, send), { delivered: 0, failed: 1 });
  const oldOutbox = await db.operationalState.findUniqueOrThrow({
    where: { key: "import-event-recipe-" + firstNotice.attemptId },
  });
  assert.equal((oldOutbox.payload as { status: string }).status, "pending");
  assert.equal(
    await db.operationalState.count({ where: { key: "import-dispatch-" + key.eventId } }),
    0,
  );

  const failed = await fixture.observe("Not found", 404);
  assert.deepEqual(failed.outcome, { status: "failed", reason: "fetch_error" });
  assert.deepEqual(failed.state.lastSuccessAt, first.state.lastSuccessAt);
  assert.equal(failed.state.nextRunAt?.getTime(), failed.state.lastAttemptAt!.getTime() + 3600_000);
  assert.equal(await readRecipeImportEvent(db, failed.claim.pin.attemptId), null);
  assert.deepEqual(await inspectArchiveCase(db, key), {
    status: "pendingBlocked",
    reason: "attemptNotCurrent",
  });
  const retaken = await fixture.observe(body);
  const current = await exactArchiveEvent(retaken.claim.pin.attemptId);
  assert.equal(current.eventId, firstNotice.eventId);
  assert.deepEqual(await verifyDispatchEvent(db, firstNotice), { ready: false, obsolete: true });
  const latest = await inspectArchiveCase(db, key);
  assert(latest.status === "pendingMatch");
  assert.equal(latest.candidateId, current.candidateId);
  assert.equal(retaken.state.consecutiveFailures, 0);
  assert.deepEqual(await fixture.drain(current.attemptId, send), { delivered: 1, failed: 0 });
  assert.equal(submissions, 2);
  assert.equal(acceptedByGateway.size, 1);
  assert.equal(
    await db.operationalState.count({ where: { key: "import-dispatch-" + key.eventId } }),
    1,
  );
  const unprocessed = await fixture.observe(body.replace("Unknown", "Unclear"));
  const unprocessedNotice = await exactArchiveEvent(unprocessed.claim.pin.attemptId);
  const renewed = await fixture.observe(body.replace("Unknown", "Unclear"));
  const renewedNotice = await exactArchiveEvent(renewed.claim.pin.attemptId);
  assert.equal(renewedNotice.eventId, unprocessedNotice.eventId);
  assert.deepEqual(await fixture.drain(unprocessedNotice.attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { superseded: 1 },
  });
  assert.deepEqual(await fixture.drain(renewedNotice.attemptId, send), { delivered: 1, failed: 0 });
  assert.equal(submissions, 3);
  assert.equal(acceptedByGateway.size, 2);
  await fixture.noEffects();
});

test("overlapping archive drains share a Gateway idempotency key before acknowledgement", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.select();
  const body = "<main>Unknown archive page</main>";
  const first = await fixture.observe(body);
  const firstNotice = await exactArchiveEvent(first.claim.pin.attemptId);
  const admitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const runsAtGateway = new Set<string>();
  const firstDrain = fixture.drain(firstNotice.attemptId, async (event) => {
    runsAtGateway.add("festival-import-" + event.eventId);
    admitted.resolve();
    await finish.promise;
  });
  try {
    await Promise.race([
      admitted.promise,
      firstDrain.then(() => assert.fail("Expected the first send to reach the Gateway")),
    ]);
    const refreshed = await fixture.observe(body);
    const newest = await exactArchiveEvent(refreshed.claim.pin.attemptId);
    assert.equal(newest.eventId, firstNotice.eventId);
    assert.deepEqual(
      await fixture.drain(newest.attemptId, async (event) => {
        runsAtGateway.add("festival-import-" + event.eventId);
      }),
      { delivered: 1, failed: 0 },
    );
    assert.equal(runsAtGateway.size, 1);
  } finally {
    finish.resolve();
    await firstDrain;
  }
  assert.equal(
    await db.operationalState.count({ where: { key: "import-dispatch-" + firstNotice.eventId } }),
    1,
  );
  await fixture.noEffects();
});

test("archive operator binds an audited hold to the current exact proof while keeping human review open", async (t) => {
  const fixture = await archiveFixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  await fixture.register();
  const body = "<main>Unknown archive page</main>";
  const selection = fixture.selection(body, { outcome: "review", reason: "heroUnproven" });
  const selected = await changeRecipeActivation(db, selection);
  const selectionReceipt = await findRecipeActivationReceipt(db, selection);
  assert(selectionReceipt);
  const first = await fixture.observe(body);
  const firstNotice = await exactArchiveEvent(first.claim.pin.attemptId);
  const reference = { sourceId: firstNotice.sourceId, eventId: firstNotice.eventId };
  const inspect = {
    operation: "inspectArchiveEvent" as const,
    case: reference,
    actorId: OPERATOR_ID,
  };
  const count = () =>
    db.adminAuditEntry.count({
      where: { action: "ingestion.recipe.hold-archive-event", target: reference.eventId },
    });
  await assert.rejects(
    reviewArchiveEvent(db, { ...inspect, actorId: fixture.scope.actorId }),
    /require the operator/,
  );
  assert.deepEqual(
    await reviewArchiveEvent(db, { ...inspect, case: { ...reference, sourceId: randomUUID() } }),
    { status: "blocked", reason: "eventMismatch" },
  );
  const firstProof = await reviewArchiveEvent(db, inspect);
  assert(firstProof.status === "ready");
  assert.equal(firstProof.candidateId, firstNotice.candidateId);
  assert.equal(await count(), 0);

  const same = await fixture.observe(body, 200, async () => {
    assert.deepEqual(await reviewArchiveEvent(db, inspect), {
      status: "blocked",
      reason: "attemptNotCurrent",
    });
  });
  const latestNotice = await exactArchiveEvent(same.claim.pin.attemptId);
  assert.equal(latestNotice.eventId, firstNotice.eventId);
  const heldCommand = {
    ...inspect,
    operation: "holdArchiveEvent" as const,
    proofSha256: firstProof.proofSha256,
  };
  assert.deepEqual(await reviewArchiveEvent(db, heldCommand), {
    status: "blocked",
    reason: "archiveProofChanged",
  });
  assert.equal(await count(), 0);
  const latest = await reviewArchiveEvent(db, inspect);
  assert(latest.status === "ready");
  assert.equal(latest.candidateId, latestNotice.candidateId);
  assert.equal(latest.captureId, same.stored.recipeCapture?.id);
  assert.equal(latest.attemptId, same.claim.pin.attemptId);
  assert.equal(latest.manifestSha256, same.stored.recipeCapture?.manifestSha256);
  assert.equal(latest.editionId, fixture.edition.id);
  assert.equal(latest.generation, same.claim.pin.generation);
  assert.equal(latest.sourceUrl, fixture.url);
  const exact = { ...heldCommand, proofSha256: latest.proofSha256 };
  const [receipt, retry] = await Promise.all([
    reviewArchiveEvent(db, exact),
    reviewArchiveEvent(db, exact),
  ]);
  assert(receipt.status === "held");
  assert.equal(receipt.candidateId, latest.candidateId);
  assert.deepEqual(retry, receipt);
  assert.equal(await count(), 1);
  assert.deepEqual(await reviewArchiveEvent(db, inspect), receipt);
  assert.deepEqual(await verifyDispatchEvent(db, latestNotice), { ready: false, obsolete: true });
  const lead = { ...reference, actorId: fixture.scope.actorId };
  const current = await inspectArchiveCase(db, lead);
  assert(current.status === "pendingMatch");
  assert.equal(current.operatorHoldAuditId, receipt.auditId);
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: latest.candidateId } }))
      .reviewState,
    "PENDING",
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where: fixture.where }), same.state);

  assert.equal(
    (await db.importerRecipeCaptureBody.deleteMany({ where: { runId: latest.captureId } })).count,
    1,
  );
  assert.deepEqual(await reviewArchiveEvent(db, exact), receipt);
  assert.deepEqual(await reviewArchiveEvent(db, heldCommand), {
    status: "blocked",
    reason: "decisionConflict",
  });

  const refreshed = await fixture.observe(body);
  const pendingEvent = await readRecipeImportEvent(db, refreshed.claim.pin.attemptId);
  assert(pendingEvent?.profile === "archive");
  assert.deepEqual(await prepareRecipeImportEvent(db, pendingEvent, new Date(), {}), {
    reason: "review_closed",
  });
  const stillPending = await inspectArchiveCase(db, lead);
  assert(stillPending.status === "pendingMatch");
  assert.notEqual(stillPending.candidateId, latest.candidateId);
  assert.equal(stillPending.operatorHoldAuditId, receipt.auditId);
  assert.deepEqual(await reviewArchiveEvent(db, exact), receipt);
  assert.equal(
    refreshed.state.nextRunAt?.getTime(),
    refreshed.state.lastSuccessAt!.getTime() + cadenceSeconds * 1000,
  );
  const rejected = await rejectRecipeReview(db, {
    actorId: lead.actorId,
    candidateId: stillPending.candidateId,
    captureId: stillPending.captureId,
    manifestSha256: stillPending.manifestSha256,
    reason: "insufficientEvidence",
  });
  assert(rejected.status === "rejected");
  assert.deepEqual(await reviewArchiveEvent(db, exact), receipt);
  const changed = await fixture.observe(body.replace("Unknown", "Changed"));
  const newNotice = await exactArchiveEvent(changed.claim.pin.attemptId);
  assert.notEqual(newNotice.eventId, reference.eventId);
  assert.equal(
    (
      await reviewArchiveEvent(db, {
        ...inspect,
        case: { sourceId: newNotice.sourceId, eventId: newNotice.eventId },
      })
    ).status,
    "ready",
  );
  assert.equal(await count(), 1);
  const latestBeforeRollback = await db.festivalSource.findUniqueOrThrow({ where: fixture.where });
  const deactivated = await changeRecipeActivation(db, {
    ...fixture.scope,
    expectedGeneration: selected.generation,
    reason: "Restore the manual route after protected review",
    target: null,
  });
  assert.equal(deactivated.generation, selected.generation + 1);
  const latestAfterRollback = await db.festivalSource.findUniqueOrThrow({ where: fixture.where });
  assert.deepEqual(
    { ...latestAfterRollback, legacyReviewAfter: latestBeforeRollback.legacyReviewAfter },
    latestBeforeRollback,
  );
  assert.deepEqual(await findRecipeActivationReceipt(db, selection), selectionReceipt);
  assert.deepEqual(await reviewArchiveEvent(db, exact), receipt);
  assert.deepEqual(
    await rejectRecipeReview(db, {
      actorId: lead.actorId,
      candidateId: stillPending.candidateId,
      captureId: stillPending.captureId,
      manifestSha256: stillPending.manifestSha256,
      reason: "insufficientEvidence",
    }),
    rejected,
  );
  assert.deepEqual(await verifyDispatchEvent(db, newNotice), { ready: false, obsolete: true });
  await fixture.noEffects();
});

test("archive hold retries two PostgreSQL aborts and bounds retries without duplicating audit receipts", async (t) => {
  const fixture = await archiveFixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  await fixture.register();
  const firstBody = "<main>Unknown archive page</main>";
  await fixture.select(firstBody, { outcome: "review", reason: "heroUnproven" });
  async function prepareHold(body: string) {
    const observed = await fixture.observe(body);
    const notice = await exactArchiveEvent(observed.claim.pin.attemptId);
    const event = { sourceId: notice.sourceId, eventId: notice.eventId };
    const proof = await reviewArchiveEvent(db, {
      operation: "inspectArchiveEvent",
      case: event,
      actorId: OPERATOR_ID,
    });
    assert(proof.status === "ready");
    const command = {
      operation: "holdArchiveEvent" as const,
      case: event,
      actorId: OPERATOR_ID,
      proofSha256: proof.proofSha256,
    };
    return { command, proof, state: observed.state };
  }
  const first = await prepareHold(firstBody);

  t.after(async () => {
    await db.$executeRaw`DROP TRIGGER IF EXISTS archive_hold_retry_fixture_fault ON "AdminAuditEntry"`;
    await db.$executeRaw`DROP FUNCTION IF EXISTS archive_hold_retry_fixture_fault()`;
    await db.$executeRaw`DROP TABLE IF EXISTS archive_hold_retry_fixture_config`;
    await db.$executeRaw`DROP SEQUENCE IF EXISTS archive_hold_retry_fixture_attempts`;
  });
  await db.$executeRaw`CREATE SEQUENCE archive_hold_retry_fixture_attempts`;
  await db.$executeRaw`
    CREATE TABLE archive_hold_retry_fixture_config (event_id text, max_failed integer, error_code text)
  `;
  await db.$executeRaw`
    CREATE FUNCTION archive_hold_retry_fixture_fault() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      fault archive_hold_retry_fixture_config%ROWTYPE;
    BEGIN
      SELECT * INTO fault FROM archive_hold_retry_fixture_config WHERE event_id = NEW.target;
      IF FOUND AND nextval('archive_hold_retry_fixture_attempts') <= fault.max_failed THEN
        RAISE EXCEPTION 'fixture archive hold audit failure' USING ERRCODE = fault.error_code;
      END IF;
      RETURN NEW;
    END;
    $$
  `;
  await db.$executeRaw`
    CREATE TRIGGER archive_hold_retry_fixture_fault BEFORE INSERT ON "AdminAuditEntry"
    FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.hold-archive-event')
    EXECUTE FUNCTION archive_hold_retry_fixture_fault()
  `;
  async function inject(eventId: string, failures: number, sqlState: string) {
    await db.$executeRaw`DELETE FROM archive_hold_retry_fixture_config`;
    await db.$executeRaw`ALTER SEQUENCE archive_hold_retry_fixture_attempts RESTART WITH 1`;
    await db.$executeRaw`
      INSERT INTO archive_hold_retry_fixture_config VALUES (${eventId}, ${failures}, ${sqlState})
    `;
  }
  async function attempts() {
    const [row] = await db.$queryRaw<{ count: number }[]>`
      SELECT CAST(CASE WHEN is_called THEN last_value ELSE 0 END AS integer) AS count
      FROM archive_hold_retry_fixture_attempts
    `;
    return row.count;
  }
  const audits = (target: string) =>
    db.adminAuditEntry.count({
      where: {
        action: "ingestion.recipe.hold-archive-event",
        target,
        resourceKey: fixture.scope.sourceId,
      },
    });
  const candidate = (id: string) => db.ingestionCandidate.findUniqueOrThrow({ where: { id } });

  await inject(first.command.case.eventId, 2, "40001");
  const originalCandidate = await candidate(first.proof.candidateId);
  const receipt = await reviewArchiveEvent(db, first.command);
  assert(receipt.status === "held");
  assert.equal(receipt.candidateId, first.proof.candidateId);
  assert.equal(await attempts(), 3);
  assert.equal(await audits(first.command.case.eventId), 1);
  assert.deepEqual(await reviewArchiveEvent(db, first.command), receipt);
  assert.equal(await attempts(), 3);
  assert.deepEqual(await candidate(first.proof.candidateId), originalCandidate);
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: fixture.where }),
    first.state,
  );

  const second = await prepareHold("<main>Another undated archive page</main>");
  const target = second.command.case.eventId;
  const nextCandidate = await candidate(second.proof.candidateId);
  await inject(target, 8, "22023");
  await assert.rejects(
    reviewArchiveEvent(db, second.command),
    /fixture archive hold audit failure/,
  );
  assert.equal(await attempts(), 1);
  assert.equal(await audits(target), 0);
  await inject(target, 8, "40001");
  await assert.rejects(reviewArchiveEvent(db, second.command), /write conflict or a deadlock/);
  assert.equal(await attempts(), 4);
  assert.equal(await audits(target), 0);
  assert.deepEqual(await candidate(second.proof.candidateId), nextCandidate);
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: fixture.where }),
    second.state,
  );

  await inject(target, 1, "40P01");
  const recovered = await reviewArchiveEvent(db, second.command);
  assert(recovered.status === "held");
  assert.equal(await attempts(), 2);
  assert.equal(await audits(target), 1);
  assert.deepEqual(await reviewArchiveEvent(db, second.command), recovered);
  assert.deepEqual(await candidate(second.proof.candidateId), nextCandidate);
  await fixture.noEffects();
});

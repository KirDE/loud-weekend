import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { db } from "../lib/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  prepareRecipeImportEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import {
  inspectStagedRecipeReview,
  lockCompletedRecipeCandidate,
} from "../lib/ingestion/recipes/review-preflight.ts";
import { rejectRecipeReview } from "../lib/ingestion/recipes/review-rejection.ts";
import { readSealedRecipeManifest } from "../lib/ingestion/recipes/sealed-replay.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  archiveFixtureBinding,
  archiveFixtureBodies,
  archiveFixtureRecipe,
} from "./support/recipe-archive-watch.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const currentFixture = await readFile(archiveFixtureBodies("home"), "utf8");
const englishFixture = await readFile(archiveFixtureBodies("english"), "utf8");
const commit = "1".repeat(40);
const cadenceSeconds = 86400;

async function archiveFixture(t: TestContext) {
  const slug = "recipe-archive-" + randomUUID();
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
  t.after(() =>
    db.$transaction(async (tx) => {
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin } });
      await tx.festivalSource.update({ where, data: { enabled: false } });
    }),
  );
  const register = () => registerRecipeDraft(db, scope, binding, archiveFixtureRecipe);
  const selectDisposable = () =>
    db.importerRecipeActivation.create({
      data: { sourceId: source.id, revision: 1, generation: 1 },
    });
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
  return { where, register, selectDisposable, scope, url, observe, noEffects, edition };
}

test("native known archives acknowledge daily success without candidates or review events", async (t) => {
  const fixture = await archiveFixture(t);
  const { where, scope, url } = fixture;
  await db.festivalSource.update({ where, data: { fetchUrl: url + "alternate" } });
  await assert.rejects(fixture.register(), /exact direct current manual source/);
  await db.festivalSource.update({ where, data: { fetchUrl: null } });
  await fixture.register();
  await assert.rejects(
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Prove the archive rollout gate",
      target: {
        revision: 1,
        captures: [
          { format: "html", url, body: currentFixture, observedAt: new Date().toISOString() },
        ],
      },
    }),
    /verified protected review destination/,
  );
  await fixture.selectDisposable();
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
  await fixture.noEffects();
});

test("ambiguous 200 stays healthy for exact protected disposition while 404 keeps native backoff", async (t) => {
  const fixture = await archiveFixture(t);
  await fixture.register();
  await fixture.selectDisposable();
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
      {},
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
    assert.deepEqual(await prepareRecipeImportEvent(db, saved, new Date(), {}), {});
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
  await fixture.selectDisposable();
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

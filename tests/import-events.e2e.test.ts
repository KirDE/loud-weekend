import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "../lib/db.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { catalogSeed } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { persistAttempt, createIngestionRun } from "../lib/ingestion/repository.ts";
import {
  drainImportEvents,
  prepareImportEvent,
  verifyDispatchEvent,
} from "../lib/ingestion/import-events.ts";
import {
  claimParserRepair,
  enqueueParserRepair,
  finishParserRepair,
} from "../lib/ingestion/parser-repairs.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { fingerprint } from "../lib/ingestion/agent-contract.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  readLineupReviewEvent,
  readOrganizerReviewEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
let sourceId: string, runId: string, url: string;
test.beforeEach(async () => {
  await db.operationalState.deleteMany();
  await db.festivalSource.deleteMany({ where: { festivalSlug: "synthetic-fest" } });
  await seedCatalog(db, catalogSeed);
  const festival = await db.festival.findUniqueOrThrow({ where: { slug: "synthetic-fest" } });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festivalId: festival.id, recordState: "CURRENT" },
  });
  url = "https://festival.example.test/" + randomUUID();
  const source = await db.festivalSource.create({
    data: {
      festivalSlug: festival.slug,
      festivalId: festival.id,
      editionId: edition.id,
      editionYear: edition.year,
      url,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      configurationBackfilledAt: new Date(Date.now() - 10000),
      enabled: true,
    },
  });
  sourceId = source.id;
  runId = (
    await createIngestionRun(db, { trigger: "TEST", sourceCommit: "event-test", totalSources: 1 })
  ).id;
});
test.after(async () => {
  await db.festivalSource.deleteMany({ where: { festivalSlug: "synthetic-fest" } });
  await db.operationalState.deleteMany();
  await db.$disconnect();
});
async function fail() {
  return persistAttempt(db, {
    runId,
    festivalSlug: "synthetic-fest",
    requestedUrl: url,
    httpStatus: 200,
    durationMs: 1,
    startedAt: new Date(),
    endedAt: new Date(),
    error: "parser_error",
  });
}
test("actual failed attempt atomically requests repair; delivery is once per issue, not per check", async () => {
  await fail();
  assert.equal(
    await db.operationalState.count({ where: { key: { startsWith: "import-event-" } } }),
    1,
  );
  const sent: any[] = [];
  assert.deepEqual(
    await drainImportEvents(db, async (e) => {
      sent.push(e);
    }),
    { delivered: 1, failed: 0 },
  );
  assert.equal(sent[0].kind, "source");
  assert.equal(sent[0].sourceId, sourceId);
  assert.deepEqual(Object.keys(sent[0]).sort(), ["eventId", "issueId", "kind", "sourceId"]);
  assert.deepEqual(await verifyDispatchEvent(db, sent[0]), { ready: true, obsolete: false });
  await fail();
  await drainImportEvents(db, async (e) => {
    sent.push(e);
  });
  assert.equal(sent.length, 1);
});
test("transport outage retains durable pending request and does not change source/candidate state", async () => {
  await fail();
  const before = await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  assert.deepEqual(
    await drainImportEvents(db, async () => {
      throw new Error("offline");
    }),
    { delivered: 0, failed: 1 },
  );
  const row = await db.operationalState.findFirstOrThrow({
    where: { key: { startsWith: "import-event-" } },
  });
  assert.equal((row.payload as any).status, "pending");
  assert.equal(row.leaseOwner, null);
  assert.ok(new Date((row.payload as any).notBefore) > new Date());
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } }), before);
  await db.operationalState.update({
    where: { key: row.key },
    data: { payload: { ...(row.payload as any), notBefore: new Date(0).toISOString() } },
  });
  assert.equal((await drainImportEvents(db, async () => {})).delivered, 1);
});
test("active importer lease defers without a model; stale and resolved cases are dropped", async () => {
  const a = await fail();
  await db.festivalSource.update({
    where: { id: sourceId },
    data: { leaseOwner: "worker", leaseExpiresAt: new Date(Date.now() + 60000) },
  });
  let calls = 0;
  assert.equal(
    (
      await drainImportEvents(db, async () => {
        calls++;
      })
    ).delivered,
    0,
  );
  assert.equal(calls, 0);
  const result = await prepareImportEvent(db, { kind: "source", sourceId, attemptId: a.id });
  assert.ok(result.defer);
  await db.festivalSource.update({
    where: { id: sourceId },
    data: { leaseOwner: null, leaseExpiresAt: null },
  });
  const ready = await prepareImportEvent(db, { kind: "source", sourceId, attemptId: a.id });
  assert.ok(ready.event);
  if (ready.event?.kind !== "source") throw new Error();
  await db.operationalState.create({
    data: { key: "ingestion-agent-" + ready.event.issueId, payload: { status: "resolved" } },
  });
  assert.deepEqual(await verifyDispatchEvent(db, ready.event), { ready: false, obsolete: true });
});
test("repair creation is transactional, deduplicated and completion never wakes a model", async () => {
  const context = { sourceId, issueId: "c".repeat(64), festivalSlug: "synthetic-fest" };
  await assert.rejects(
    db.$transaction(async (tx) => {
      await enqueueParserRepair(tx, context);
      throw new Error("rollback");
    }),
  );
  assert.equal(await db.operationalState.count(), 0);
  const id = await db.$transaction((tx) => enqueueParserRepair(tx, context));
  await db.$transaction((tx) => enqueueParserRepair(tx, context));
  const sent: any[] = [];
  assert.equal(
    (
      await drainImportEvents(db, async (e) => {
        sent.push(e);
      })
    ).delivered,
    1,
  );
  assert.equal(sent[0].repairId, id);
  await db.operationalState.update({
    where: { key: "parser-repair-" + id },
    data: { payload: { status: "completed" } },
  });
  assert.deepEqual(await verifyDispatchEvent(db, sent[0]), { ready: false, obsolete: true });
});
test("an initial repair event becomes obsolete when its repair is explicitly deferred", async () => {
  const id = await db.$transaction((tx) =>
    enqueueParserRepair(tx, { sourceId, issueId: "d".repeat(64), festivalSlug: "synthetic-fest" }),
  );
  const initial = await prepareImportEvent(db, { kind: "repair", repairId: id });
  assert.ok(initial.event);
  const claim = await claimParserRepair(db, id);
  const retry = { status: "retry", reason: "Waiting for a verified release" } as const;
  await finishParserRepair(db, id, claim.leaseToken, retry);
  assert.deepEqual(await verifyDispatchEvent(db, initial.event), { ready: false, obsolete: true });

  const outboxKey = "import-event-" + id;
  const sent: unknown[] = [];
  const send = async (event: unknown) => {
    sent.push(event);
  };
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  const initialRow = await db.operationalState.findUniqueOrThrow({ where: { key: outboxKey } });
  assert.equal((initialRow.payload as { status: string }).status, "done");

  // Advance the disposable fixture through the next producer retry without sleeping.
  const repairKey = "parser-repair-" + id;
  const repair = await db.operationalState.findUniqueOrThrow({ where: { key: repairKey } });
  const retryAt = new Date(0).toISOString();
  const payload = repair.payload as { resultHash: string; retryAt: string };
  const oldRetryKey =
    "import-event-" +
    id +
    "-" +
    fingerprint({ hash: payload.resultHash, retryAt: payload.retryAt });
  const newRetryKey =
    "import-event-" + id + "-" + fingerprint({ hash: payload.resultHash, retryAt });
  const pending = await db.operationalState.findUniqueOrThrow({ where: { key: oldRetryKey } });
  await db.$transaction([
    db.operationalState.update({
      where: { key: repairKey },
      data: { payload: { ...payload, retryAt } },
    }),
    db.operationalState.update({
      where: { key: oldRetryKey },
      data: { key: newRetryKey, payload: { ...(pending.payload as object), notBefore: retryAt } },
    }),
  ]);
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 1, failed: 0 });
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  assert.deepEqual(sent, [
    { kind: "repair", repairId: id, eventId: fingerprint({ repairId: id, retryAt }) },
  ]);
});

test("empty/healthy idle importer and missing attempts do not dispatch", async () => {
  assert.deepEqual(
    await drainImportEvents(db, async () => {
      throw new Error("must not send");
    }),
    { delivered: 0, failed: 0 },
  );
});

async function lineupEventFixture() {
  const key = "lineup-event-" + randomUUID();
  const actor = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug: key,
      name: "Dated lineup fixture",
      country: "Switzerland",
      countryCode: "CH",
      officialUrl: datedLineupFixtureBinding.origin,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      recordState: "CURRENT",
      startDate: new Date("2027-08-20"),
      endDate: new Date("2027-08-22"),
      completeness: "PARTIAL",
      status: "PARTIAL",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear: edition.year,
      url: datedLineupFixtureUrl,
      strategies: ["official_markup"],
      parserKey: "manual_review",
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  let generation = 0;
  const [step] = datedLineupFixtureRecipe.steps;
  const select = async (additive: boolean) => {
    const revision = generation + 1;
    await registerRecipeDraft(
      db,
      scope,
      { ...datedLineupFixtureBinding, revision },
      {
        ...datedLineupFixtureRecipe,
        revision,
        steps: [
          additive
            ? {
                ...step,
                lineupCardInterval: { ...step.lineupCardInterval, reviewPolicy: "additive" },
              }
            : step,
        ],
      },
    );
    const selected = await changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: generation,
      reason: "Exercise the exact fixture wake-up profile",
      target: {
        revision,
        captures: [
          {
            format: "html",
            url: source.url,
            body: datedLineupFixtureHtml(),
            observedAt: new Date().toISOString(),
          },
        ],
      },
    });
    generation = selected.generation;
    return selected;
  };
  const run = async (body: string, status = 200) => {
    // Make the next observation due on the disposable source without waiting a week.
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (target) => {
        assert.equal(target, source.url);
        const response = new Response(body, { status, headers: { "content-type": "text/html" } });
        return Object.defineProperty(response, "url", { value: source.url });
      },
    );
    return {
      result,
      attemptId: claim.pin.attemptId,
      event: await readRecipeImportEvent(db, claim.pin.attemptId),
    };
  };
  return {
    select,
    run,
    scope,
    source,
    edition,
    rollback: () =>
      changeRecipeActivation(db, {
        ...scope,
        expectedGeneration: generation,
        reason: "Rollback the exact fixture wake-up generation",
        target: null,
      }),
  };
}

test("dated additive lineup handoff is exact and durable without changing organizer wire", async () => {
  const fixture = await lineupEventFixture();
  await fixture.select(false);
  const older = await fixture.run(datedLineupFixtureHtml());
  assert.deepEqual(older.result, { status: "reviewPending" });
  assert.equal(older.event, null, "unchanged-only drafts keep their existing manual review lane");

  const selected = await fixture.select(true);
  const staged = await fixture.run(datedLineupFixtureHtml());
  assert.deepEqual(staged.result, { status: "reviewPending" });
  assert(staged.event?.notice === "review");
  assert.equal(staged.event.profile, "lineup");
  const { event } = await prepareImportEvent(db, staged.event);
  const ready = lineupReviewEvent.parse(event);
  const { profile, ...organizerShaped } = ready;
  const { candidateId, sourceId, kind, notice, eventId } = ready;
  assert.equal(
    eventId,
    fingerprint({
      kind,
      sourceId,
      generation: selected.generation,
      notice,
      episode: candidateId,
      profile,
    }),
  );
  assert.notEqual(
    eventId,
    fingerprint({ kind, sourceId, generation: selected.generation, notice, episode: candidateId }),
  );
  assert.equal(validDispatchEvent(ready), true);
  assert.equal(
    validDispatchEvent(organizerShaped),
    true,
    "existing organizer review wire is still valid",
  );
  assert.equal(validDispatchEvent({ ...ready, profile: "organizer" }), false);
  assert.equal(validDispatchEvent({ ...ready, unrelatedCapture: "text" }), false);
  assert.deepEqual(await verifyDispatchEvent(db, ready), { ready: true, obsolete: false });
  assert.deepEqual(await verifyDispatchEvent(db, organizerShaped), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(await verifyDispatchEvent(db, { ...ready, candidateId: "wrong-candidate" }), {
    ready: false,
    obsolete: true,
  });
  assert.equal(
    await db.$transaction((tx) =>
      readOrganizerReviewEvent(tx, organizerShaped, selected.generation),
    ),
    null,
  );
  const sent: unknown[] = [];
  const send = async (value: unknown) => {
    sent.push(value);
  };
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 1, failed: 0 });
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  assert.deepEqual(sent, [ready]);
  const stored = await db.operationalState.findUniqueOrThrow({
    where: { key: "import-event-recipe-" + ready.attemptId },
  });
  assert.equal((stored.payload as { status: string }).status, "done");
  assert.deepEqual(
    await db.$transaction((tx) => readLineupReviewEvent(tx, ready, selected.generation)),
    staged.event,
  );
  await fixture.rollback();
  assert.deepEqual(await verifyDispatchEvent(db, ready), { ready: false, obsolete: true });
  assert.deepEqual(
    await db.$transaction((tx) => readLineupReviewEvent(tx, ready, selected.generation)),
    staged.event,
    "rollback fences pending authority while keeping the exact event for terminal receipt validation",
  );
});

test("dated additive failures carry exact profile, preserve native backoff and deduplicate by episode", async () => {
  const fixture = await lineupEventFixture();
  await fixture.select(true);
  const sent: unknown[] = [];
  const send = async (value: unknown) => {
    sent.push(value);
  };
  const fetchFailure = await fixture.run("temporarily unavailable", 503);
  assert.deepEqual(fetchFailure.result, { status: "failed", reason: "fetch_error" });
  assert(fetchFailure.event?.notice === "fetch_error");
  assert.equal(fetchFailure.event.profile, "lineup");
  const afterFailure = await db.festivalSource.findUniqueOrThrow({
    where: { id: fixture.source.id },
  });
  assert.equal(afterFailure.lastError, "fetch_error");
  assert.equal(afterFailure.consecutiveFailures, 1);
  assert(
    afterFailure.lastAttemptAt &&
      afterFailure.nextRunAt &&
      afterFailure.nextRunAt > afterFailure.lastAttemptAt,
  );
  const first = await prepareImportEvent(db, fetchFailure.event);
  assert(first.event?.kind === "recipe" && first.event.notice === "fetch_error");
  assert.equal(validDispatchEvent(first.event), true);
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 1, failed: 0 });
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: { id: fixture.source.id } }),
    afterFailure,
  );

  const repeated = await fixture.run("temporarily unavailable", 503);
  assert(repeated.event?.notice === "fetch_error");
  const newer = await prepareImportEvent(db, repeated.event);
  assert.equal(newer.event?.eventId, first.event.eventId);
  assert.deepEqual(await verifyDispatchEvent(db, first.event), { ready: false, obsolete: true });
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  assert.equal(sent.length, 1);

  const malformed = await fixture.run(
    datedLineupFixtureHtml([{ name: "Antelope", date: "20 ● 22 August" }]),
  );
  assert.deepEqual(malformed.result, { status: "failed", reason: "parser_error" });
  assert(malformed.event?.notice === "parser_error");
  assert.equal(malformed.event.profile, "lineup");
  const contradicted = await fixture.run(
    datedLineupFixtureHtml([{ name: "Antelope", date: "13 ● 14 ● 15 August" }]),
  );
  assert.deepEqual(contradicted.result, { status: "failed", reason: "parser_error" });
  assert(contradicted.event?.notice === "recipeEditionDatesMismatch");
  assert.equal(contradicted.event.profile, "lineup");
  const dates = await prepareImportEvent(db, contradicted.event);
  assert(dates.event?.kind === "recipe" && dates.event.notice === "recipeEditionDatesMismatch");
  assert.equal(validDispatchEvent(dates.event), true);
  assert.equal(validDispatchEvent({ ...dates.event, candidateId: "no-candidate" }), false);
  assert.deepEqual(await verifyDispatchEvent(db, dates.event), { ready: true, obsolete: false });
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { endDate: new Date("2027-08-23") },
  });
  assert.deepEqual(await verifyDispatchEvent(db, dates.event), { ready: false, obsolete: true });
  assert.deepEqual(await drainImportEvents(db, send), { delivered: 0, failed: 0 });
  assert.equal(sent.length, 1);
});
test(
  "a real extraction coverage gap commits one actionable event;" +
    " repeated daily observations do not call the model again",
  async () => {
    const beforeJobs = await db.catalogPlaylistRefresh.count();
    const observe = async (title: string) => {
      const fetchedAt = new Date().toISOString();
      const candidate = extractFestivalCandidate(
        `<main><h2>${title}</h2></main>`,
        {
          festivalSlug: "synthetic-fest",
          url,
          editionYear: 2027,
          strategies: ["json_ld_event"],
          enabled: true,
          refreshPolicy: "daily",
        },
        fetchedAt,
      );
      const result = evaluateCandidate(
        {
          slug: "synthetic-fest",
          editionYear: 2027,
          headliners: [],
          lineup: [],
          status: "tba",
        } as any,
        candidate,
      );
      assert.ok(result.reviewReasons.some((x) => x.includes("announcement:")));
      assert.equal(result.changes.length, 0);
      assert.equal(result.publishable, false);
      return persistAttempt(db, {
        runId,
        festivalSlug: "synthetic-fest",
        requestedUrl: url,
        httpStatus: 200,
        durationMs: 1,
        startedAt: new Date(),
        endedAt: new Date(),
        result,
      });
    };
    const sent: any[] = [];
    await observe("First names for 2027 announced!");
    assert.equal(
      (
        await drainImportEvents(db, async (event) => {
          sent.push(event);
        })
      ).delivered,
      1,
    );
    assert.deepEqual(Object.keys(sent[0]).sort(), ["eventId", "issueId", "kind", "sourceId"]);
    await observe("First names for 2027 announced!");
    assert.equal(
      (
        await drainImportEvents(db, async (event) => {
          sent.push(event);
        })
      ).delivered,
      0,
    );
    assert.equal(sent.length, 1);
    await observe("More names for 2027 announced!");
    assert.equal(
      (
        await drainImportEvents(db, async (event) => {
          sent.push(event);
        })
      ).delivered,
      1,
    );
    assert.equal(sent.length, 2);
    assert.equal(await db.catalogPlaylistRefresh.count(), beforeJobs);
  },
);
test("successful recognized empty manual result stays silent end-to-end", async () => {
  await db.festivalSource.update({
    where: { id: sourceId },
    data: { strategies: ["manual_review"], parserKey: "manual_review" },
  });
  const fetchedAt = new Date().toISOString();
  await persistAttempt(db, {
    runId,
    festivalSlug: "synthetic-fest",
    requestedUrl: url,
    httpStatus: 200,
    durationMs: 1,
    startedAt: new Date(),
    endedAt: new Date(),
    result: {
      schemaVersion: 1,
      festivalSlug: "synthetic-fest",
      sourceUrl: url,
      fetchedAt,
      publishable: false,
      reviewReasons: [],
      changes: [],
      candidate: {
        schemaVersion: 1,
        festivalSlug: "synthetic-fest",
        sourceUrl: url,
        fetchedAt,
        warnings: [],
        evidence: [],
        observedEditionYears: [],
      },
    },
  });
  assert.deepEqual(
    await drainImportEvents(db, async () => {
      throw new Error("must not send");
    }),
    { delivered: 0, failed: 0 },
  );
  const row = await db.operationalState.findFirstOrThrow({
    where: { key: { startsWith: "import-event-" } },
  });
  assert.equal((row.payload as any).status, "done");
});
test("separate failure episode after recovery is not suppressed by old receipt", async () => {
  await fail();
  const sent: any[] = [];
  await drainImportEvents(db, async (e) => {
    sent.push(e);
  });
  await db.festivalSource.update({ where: { id: sourceId }, data: { lastSuccessAt: new Date() } });
  await fail();
  await drainImportEvents(db, async (e) => {
    sent.push(e);
  });
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].eventId, sent[1].eventId);
});

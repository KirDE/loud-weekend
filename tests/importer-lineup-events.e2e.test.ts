import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { Prisma } from "@prisma/client";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "../lib/db.ts";
import { fingerprint } from "../lib/ingestion/agent-contract.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { registerRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  queueRecipeImportEvent,
  readLineupReviewEvent,
  readOrganizerReviewEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
  type RecipeDispatchEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewRecipeLineupEvent } from "../lib/ingestion/recipes/review-lineup.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

async function lineupEventFixture(t: TestContext) {
  const key = "lineup-event-" + randomUUID();
  const binding = { ...datedLineupFixtureBinding, origin: `https://${key}.example.test` };
  const url = binding.origin + binding.entryPath;
  const fixtureBody = (body: string) => body.replaceAll(datedLineupFixtureUrl, url);
  const actor = await db.user.create({ data: { email: key + "@example.test", role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug: key,
      name: "Dated lineup fixture",
      country: "Switzerland",
      countryCode: "CH",
      officialUrl: binding.origin,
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
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const dispatchKeys = new Set<string>();
  t.after(() =>
    db.$transaction(async (tx) => {
      // The next suites share this database, including the capture bodies' global quota.
      // Leave immutable manifests, drafts, pins and audits for the standard database reset.
      const attempts = { recipeCapture: { sourceId: source.id } };
      await tx.operationalState.deleteMany({
        where: {
          OR: [
            {
              key: { startsWith: "import-event-recipe-" },
              payload: { path: ["sourceId"], equals: source.id },
            },
            { key: { in: [...dispatchKeys] } },
          ],
        },
      });
      await tx.ingestionCandidate.deleteMany({ where: { attempt: attempts } });
      await tx.ingestionRun.deleteMany({ where: { attempts: { some: attempts } } });
      await tx.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
      await tx.importerRecipeOriginBudget.deleteMany({ where: { origin: binding.origin } });
      await tx.festivalSource.update({ where: { id: source.id }, data: { enabled: false } });
      await tx.festival.delete({ where: { id: festival.id } });
    }),
  );
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  let generation = 0;
  const [step] = datedLineupFixtureRecipe.steps;
  const select = async (additive: boolean) => {
    const revision = generation + 1;
    await registerRecipeDraft(
      db,
      scope,
      { ...binding, revision },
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
            body: fixtureBody(datedLineupFixtureHtml()),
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
        const response = new Response(fixtureBody(body), {
          status,
          headers: { "content-type": "text/html" },
        });
        return Object.defineProperty(response, "url", { value: source.url });
      },
    );
    return {
      result,
      attemptId: claim.pin.attemptId,
      event: await readRecipeImportEvent(db, claim.pin.attemptId),
    };
  };
  const drain = async (attemptId: string, send: (value: RecipeDispatchEvent) => Promise<void>) => {
    // Test the real dispatcher with only this fixture's event eligible ahead of existing work.
    const key = "import-event-recipe-" + attemptId;
    await db.operationalState.update({
      where: { key, payload: { path: ["sourceId"], equals: source.id } },
      data: { updatedAt: new Date(0) },
    });
    return drainImportEvents(
      db,
      async (event) => {
        assert(event.kind === "recipe" && event.sourceId === source.id);
        dispatchKeys.add("import-dispatch-" + event.eventId);
        await send(event);
      },
      1,
    );
  };
  return {
    select,
    run,
    drain,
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

test("dated additive lineup handoff is exact and durable without changing organizer wire", async (t) => {
  const fixture = await lineupEventFixture(t);
  await fixture.select(false);
  const older = await fixture.run(datedLineupFixtureHtml());
  assert.deepEqual(older.result, { status: "reviewPending" });
  assert.equal(older.event, null, "unchanged-only drafts keep their existing manual review lane");

  const selected = await fixture.select(true);
  const staged = await fixture.run(datedLineupFixtureHtml());
  assert.deepEqual(staged.result, { status: "reviewPending" });
  assert(staged.event?.notice === "review");
  assert.equal(staged.event.profile, "lineup");
  const { event } = await prepareRecipeImportEvent(db, staged.event);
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
  assert.deepEqual(await fixture.drain(staged.attemptId, send), { delivered: 1, failed: 0 });
  const completedAt = new Date(staged.event.completedAt);
  await db.$transaction((tx) =>
    queueRecipeImportEvent(
      tx,
      { sourceId, candidateId, attemptId: staged.attemptId, notice, profile },
      completedAt,
    ),
  );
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

test("dated additive failures carry exact profile, preserve native backoff and deduplicate by episode", async (t) => {
  const fixture = await lineupEventFixture(t);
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
  const first = await prepareRecipeImportEvent(db, fetchFailure.event);
  assert(first.event?.kind === "recipe" && first.event.notice === "fetch_error");
  assert.equal(validDispatchEvent(first.event), true);
  assert.deepEqual(await fixture.drain(fetchFailure.attemptId, send), { delivered: 1, failed: 0 });
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: { id: fixture.source.id } }),
    afterFailure,
  );

  const repeated = await fixture.run("temporarily unavailable", 503);
  assert(repeated.event?.notice === "fetch_error");
  const newer = await prepareRecipeImportEvent(db, repeated.event);
  assert.equal(newer.event?.eventId, first.event.eventId);
  assert.deepEqual(await verifyDispatchEvent(db, first.event), { ready: false, obsolete: true });
  assert.deepEqual(await fixture.drain(repeated.attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { already_sent: 1 },
  });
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
  const dates = await prepareRecipeImportEvent(db, contradicted.event);
  assert(dates.event?.kind === "recipe" && dates.event.notice === "recipeEditionDatesMismatch");
  assert.equal(validDispatchEvent(dates.event), true);
  assert.equal(validDispatchEvent({ ...dates.event, candidateId: "no-candidate" }), false);
  assert.deepEqual(await verifyDispatchEvent(db, dates.event), { ready: true, obsolete: false });
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { endDate: new Date("2027-08-23") },
  });
  assert.deepEqual(await verifyDispatchEvent(db, dates.event), { ready: false, obsolete: true });
  assert.deepEqual(await fixture.drain(contradicted.attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { catalogue_changed: 1 },
  });
  assert.equal(sent.length, 1);
});

test("a review survives a release that cannot read it and a superseded one keeps its reason", async (t) => {
  const fixture = await lineupEventFixture(t);
  await fixture.select(true);
  const { attemptId, event } = await fixture.run(datedLineupFixtureHtml());
  assert(event?.notice === "review");
  const where = { key: "import-event-recipe-" + attemptId };
  const stored = async () =>
    (await db.operationalState.findUniqueOrThrow({ where })).payload as Prisma.JsonObject;
  const store = (payload: Prisma.JsonObject) =>
    db.operationalState.update({ where, data: { payload } });
  const queued = await stored();
  const sent: RecipeDispatchEvent[] = [];
  const send = async (value: RecipeDispatchEvent) => {
    sent.push(value);
  };

  // An older release does not know the profile. Only the retry time may change.
  const unknown = { ...queued, profile: "future-review" };
  await store(unknown);
  assert.deepEqual(await fixture.drain(attemptId, send), { delivered: 0, failed: 1 });
  const { notBefore, ...waiting } = await stored();
  assert.deepEqual({ ...waiting, notBefore: queued.notBefore }, unknown);
  assert(Date.parse(String(notBefore)) > Date.now());

  // The next release knows the profile again and the retry is due.
  await store(queued);
  assert.deepEqual(await fixture.drain(attemptId, send), { delivered: 1, failed: 0 });
  assert.deepEqual(await stored(), { ...queued, status: "done" });
  await fixture.drain(attemptId, send);
  assert.deepEqual(
    sent.map((value) => value.attemptId),
    [attemptId],
  );

  // A later observation replaces a review that was still waiting.
  await store(queued);
  await db.operationalState.deleteMany({ where: { key: "import-dispatch-" + sent[0].eventId } });
  await fixture.run("temporarily unavailable", 503);
  assert.deepEqual(await fixture.drain(attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { superseded: 1 },
  });
  assert.deepEqual(await stored(), { ...queued, status: "done", reason: "superseded" });
  assert.equal(sent.length, 1);
});

test("a full bill keeps canonical owners across apostrophe and trailing-dot spellings", async (t) => {
  const fixture = await lineupEventFixture(t);
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  const suffix = randomUUID().replaceAll("-", "");
  const artist = (name: string, linked: boolean) =>
    db.artist.create({
      data: {
        name,
        slug: randomUUID(),
        aliases: [],
        identityState: linked ? "LINKED" : "UNRESOLVED",
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        ...(linked && { identities: { create: { provider: "fixture", externalId: suffix } } }),
      },
    });
  const retained = await artist(`Retained ${suffix}.`, false);
  const added = await artist(`Fixture O'Act ${suffix}`, true);
  await db.lineupEntry.create({
    data: { editionId: fixture.edition.id, artistId: retained.id, billing: "LINEUP", position: 0 },
  });
  await fixture.select(true);
  const billingText = `Fixture O\u2019Act ${suffix}`;
  const staged = await fixture.run(
    datedLineupFixtureHtml([{ name: `Retained ${suffix}` }, { name: billingText }]),
  );
  assert(staged.event);
  const { event } = await prepareRecipeImportEvent(db, staged.event);
  const command = { actorId: OPERATOR_ID, event: lineupReviewEvent.parse(event) };
  const inspect = () =>
    reviewRecipeLineupEvent(db, { ...command, operation: "inspectLineupEvent" });

  const ready = await inspect();
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.deepEqual(ready.proof.additions, [{ artistId: added.id, billingText }]);

  const rival = await artist(`Fixture O\u2018Act ${suffix}`, false);
  assert.deepEqual(await inspect(), { status: "blocked", reason: "rosterIdentityNotEstablished" });
  await db.artist.delete({ where: { id: rival.id } });

  const { proofSha256 } = ready.proof;
  const receipt = await reviewRecipeLineupEvent(db, {
    ...command,
    operation: "approveLineupEvent",
    proofSha256,
  });
  assert(receipt.status === "approved" && receipt.publicationId);
  const roster = await db.lineupEntry.findMany({
    where: { editionId: fixture.edition.id },
    orderBy: { position: "asc" },
  });
  assert.deepEqual(
    roster.map(({ artistId }) => artistId),
    [retained.id, added.id],
  );
});

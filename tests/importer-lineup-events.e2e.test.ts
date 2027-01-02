import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { Prisma } from "@prisma/client";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { fingerprint } from "../lib/ingestion/agent-contract.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { drainImportEvents, verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  queueRecipeImportEvent,
  readLineupReviewEvent,
  readRecipeImportEvent,
  prepareRecipeImportEvent,
  type RecipeDispatchEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { reviewRecipeLineupEvent } from "../lib/ingestion/recipes/review-lineup.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { selectProgram, storeRetiredCardDraft } from "./support/program-selection.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupProgram,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

async function lineupEventFixture(t: TestContext) {
  const key = "lineup-event-" + randomUUID().replaceAll("-", "");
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
  const cardWitness = await storeRetiredCardDraft(db, scope, binding, datedLineupFixtureRecipe);
  const select = () =>
    selectProgram(
      db,
      scope,
      { binding, recipe: datedLineupProgram(festival.slug) },
      fixtureBody(datedLineupFixtureHtml()),
      { cardWitness },
    );
  const run = async (body: string, status = 200) => {
    // Make the next observation due on the disposable source without waiting a week.
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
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
      event: await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId),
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
      databaseOf(db),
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
      changeRecipeActivation(databaseOf(db), {
        ...scope,
        expectedGeneration: 1,
        reason: "Rollback the exact fixture wake-up generation",
        target: null,
      }),
  };
}

test("the line-up handoff of a program is exact and durable", async (t) => {
  const fixture = await lineupEventFixture(t);
  const selected = await fixture.select();
  const staged = await fixture.run(datedLineupFixtureHtml());
  assert.deepEqual(staged.result, { status: "reviewPending" });
  assert(staged.event?.notice === "review");
  assert.equal(staged.event.profile, "lineup");
  const { event } = await prepareRecipeImportEvent(databaseOf(db), staged.event);
  const ready = lineupReviewEvent.parse(event);
  const { profile, ...withoutProfile } = ready;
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
  assert.equal(validDispatchEvent(ready), true);
  assert.equal(validDispatchEvent(withoutProfile), false, "a review names its profile");
  assert.equal(validDispatchEvent({ ...ready, profile: "organizer" }), false);
  assert.equal(validDispatchEvent({ ...ready, unrelatedCapture: "text" }), false);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), ready), {
    ready: true,
    obsolete: false,
  });
  assert.deepEqual(
    await verifyDispatchEvent(databaseOf(db), { ...ready, candidateId: "wrong-candidate" }),
    {
      ready: false,
      obsolete: true,
    },
  );
  const sent: unknown[] = [];
  const send = async (value: unknown) => {
    sent.push(value);
  };
  assert.deepEqual(await fixture.drain(staged.attemptId, send), { delivered: 1, failed: 0 });
  const completedAt = new Date(staged.event.completedAt);
  await databaseOf(db).transaction((tx) =>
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
    await databaseOf(db).transaction((tx) => readLineupReviewEvent(tx, ready, selected.generation)),
    staged.event,
  );
  await fixture.rollback();
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), ready), {
    ready: false,
    obsolete: true,
  });
  assert.deepEqual(
    await databaseOf(db).transaction((tx) => readLineupReviewEvent(tx, ready, selected.generation)),
    staged.event,
    "rollback fences pending authority while keeping the exact event for terminal receipt validation",
  );
});

test("a second drain does not send a wake-up that is still being delivered", async (t) => {
  const fixture = await lineupEventFixture(t);
  await fixture.select();
  const { attemptId } = await fixture.run(datedLineupFixtureHtml());
  const sent: string[] = [];
  const admitted = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const first = fixture.drain(attemptId, async ({ eventId }) => {
    sent.push(eventId);
    admitted.resolve();
    await finish.promise;
  });
  try {
    await Promise.race([admitted.promise, first]);
    await fixture.drain(attemptId, async ({ eventId }) => {
      sent.push(eventId);
    });
  } finally {
    finish.resolve();
  }
  assert.deepEqual(await first, { delivered: 1, failed: 0 });
  assert.equal(sent.length, 1);
  const key = "import-dispatch-" + sent[0];
  assert.equal(await db.operationalState.count({ where: { key } }), 1);
});

test("contradicted dates wake the line-up review until the catalogue changes", async (t) => {
  const fixture = await lineupEventFixture(t);
  await fixture.select();
  const contradicted = await fixture.run(
    datedLineupFixtureHtml([{ name: "Antelope", date: "13 ● 14 ● 15 August" }]),
  );
  assert.deepEqual(contradicted.result, { status: "failed", reason: "parser_error" });
  assert(contradicted.event?.notice === "recipeEditionDatesMismatch");
  assert.equal(contradicted.event.profile, "lineup");
  const failed = await db.festivalSource.findUniqueOrThrow({ where: { id: fixture.source.id } });
  assert.equal(failed.consecutiveFailures, 1);
  assert(failed.lastAttemptAt && failed.nextRunAt && failed.nextRunAt > failed.lastAttemptAt);
  const { event } = await prepareRecipeImportEvent(databaseOf(db), contradicted.event);
  assert(event?.kind === "recipe" && event.notice === "recipeEditionDatesMismatch");
  assert.equal(validDispatchEvent(event), true);
  assert.equal(validDispatchEvent({ ...event, candidateId: "no-candidate" }), false);
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: true,
    obsolete: false,
  });
  await db.festivalEdition.update({
    where: { id: fixture.edition.id },
    data: { endDate: new Date("2027-08-23") },
  });
  assert.deepEqual(await verifyDispatchEvent(databaseOf(db), event), {
    ready: false,
    obsolete: true,
  });
  const send = async () => assert.fail("A closed failure must not be sent");
  assert.deepEqual(await fixture.drain(contradicted.attemptId, send), {
    delivered: 0,
    failed: 0,
    settled: { catalogue_changed: 1 },
  });
});

test("a review survives a release that cannot read it and a superseded one keeps its reason", async (t) => {
  const fixture = await lineupEventFixture(t);
  await fixture.select();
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
  await fixture.select();
  const billingText = `Fixture O\u2019Act ${suffix}`;
  const staged = await fixture.run(
    datedLineupFixtureHtml([{ name: `Retained ${suffix}` }, { name: billingText }]),
  );
  assert(staged.event);
  const { event } = await prepareRecipeImportEvent(databaseOf(db), staged.event);
  const command = { actorId: OPERATOR_ID, event: lineupReviewEvent.parse(event) };
  const inspect = () =>
    reviewRecipeLineupEvent(databaseOf(db), { ...command, operation: "inspectLineupEvent" });

  const ready = await inspect();
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.deepEqual(ready.proof.additions, [{ artistId: added.id, billingText }]);

  const rival = await artist(`Fixture O\u2018Act ${suffix}`, false);
  assert.deepEqual(await inspect(), { status: "blocked", reason: "rosterIdentityNotEstablished" });
  await db.artist.delete({ where: { id: rival.id } });

  const { proofSha256 } = ready.proof;
  const receipt = await reviewRecipeLineupEvent(databaseOf(db), {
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

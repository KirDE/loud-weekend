// The importer API for administrators: programs, previews, selections, reviews and the address of a source.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { databaseOf } from "./support/prisma-client.mjs";
import { db } from "./support/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { programTarget, registerOnce, selectProgram } from "./support/program-selection.ts";
import { adminClient, callRoute, SiteClient } from "./support/site-client.ts";
import { waitingLocks } from "./support/waiting-locks.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const path = "/api/admin/importer-recipes";
const foreign = { origin: "https://foreign.example.test" };
const anonymous = new SiteClient();
// Loads the handler, so that this time does not count for the first test.
await callRoute(path);
let admin;
let actorId;
const send = (body, { by = admin, headers } = {}) => by.json(path, "POST", body, headers);
const status = async (...request) => (await send(...request)).status;
async function answer(body) {
  const response = await send(body);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
const refusal = async (body) => {
  const response = await send(body);
  return [response.status, (await response.json()).detail];
};

test.before(async () => {
  const account = await adminClient();
  admin = account.client;
  actorId = account.user.id;
});
test.after(() => db.$disconnect());

const early = {
  operation: "observeEarly",
  requestId: randomUUID(),
  sourceId: "missing",
  editionId: "missing",
  revision: 1,
  generation: 1,
  reason: "Synthetic early observation",
};
const event = {
  kind: "recipe",
  notice: "review",
  profile: "lineup",
  eventId: "a".repeat(64),
  sourceId: "unknown-source",
  attemptId: randomUUID(),
  candidateId: "unknown-candidate",
};
const inspectEvent = { operation: "inspectLineupEvent", event };
const approveEvent = { operation: "approveLineupEvent", event, proofSha256: "b".repeat(64) };
const supersede = {
  operation: "supersede",
  candidateId: "unknown-candidate",
  intent: {
    sourceId: "unknown-source",
    editionId: "unknown-edition",
    captureId: "unknown-capture",
    manifestSha256: "b".repeat(64),
    attemptPinId: randomUUID(),
    revision: 1,
    generation: 1,
    expectedGeneration: 2,
    reason: "Historical selection was replaced",
  },
};

test("only an administrator of this site sends commands, and no browser decides an event", async () => {
  const token = { headers: { authorization: "Bearer fixture" } };
  const commands = [early, inspectEvent, approveEvent, supersede];
  const editor = (await adminClient("EDITOR")).client;
  const user = (await adminClient("USER")).client;
  for (const command of commands) {
    assert.equal(await status(command, { by: anonymous, ...token }), 401, command.operation);
    for (const by of [editor, user]) assert.equal(await status(command, { by }), 403);
    assert.equal(await status(command, { headers: foreign }), 403, command.operation);
  }
  const answers = [];
  for (const command of commands) answers.push(await status(command));
  assert.deepEqual(answers, [409, 403, 403, 409]);
});

test("a command with missing, additional or retired parts is not run", async () => {
  const reason = { ...supersede, intent: { ...supersede.intent, reason: "" } };
  assert.equal(await status(reason), 400);
  assert.equal(await status({ ...early, captures: [] }), 400);
  for (const operation of ["shadow", "inspectOrganizerEvent", "holdArchiveEvent"])
    assert.equal(await status({ ...early, operation }), 400, operation);
  const large = { operation: "validate", padding: "x".repeat(5 * 1024 * 1024) };
  assert.equal(await status(large), 413);
  assert.equal(await status({ operation: "candidate", candidateId: "missing" }), 404);
  assert.deepEqual(await answer({ operation: "identities", artistIds: ["missing"] }), []);
});

const authority = { artistPathPrefix: "/acts/", continuationText: "More to come." };
const locators = { scope: "main", heading: "h1", date: ".dates", continuation: ".more" };

/** A current edition with one page that announces one known artist. */
async function addSource() {
  const key = randomUUID();
  const origin = `https://recipe-${key}.example.test`;
  const url = `${origin}/edition`;
  const festival = await db.festival.create({
    data: {
      slug: `recipe-api-${key}`,
      name: "Synthetic Recipe API Festival",
      officialUrl: origin,
      country: "Testland",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          startDate: new Date("2027-07-28"),
          endDate: new Date("2027-07-31"),
          sourceUpdatedAt: new Date("2026-01-01"),
        },
      },
    },
    include: { editions: true },
  });
  const editionId = festival.editions[0].id;
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId,
      editionYear: 2027,
      url,
      refreshPolicy: "weekly",
      strategies: ["manual_review"],
      parserKey: "manual_review",
      cadenceSeconds: 604_800,
      configurationBackfilledAt: new Date(),
      enabled: true,
    },
  });
  const artist = await db.artist.create({
    data: {
      slug: `recipe-api-act-${key}`,
      // A hyphen-delimited UUID segment can look like an edition year in a billed name.
      name: `First Crew ${key.replaceAll("-", "")}`,
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
      appearances: { create: { editionId, billing: "LINEUP", position: 0 } },
    },
  });
  const body = `<head><link rel="canonical" href="${url}"></head><body>
    <p class="dates">28 - 31 July 2027</p><main><h1>Line-up 2027</h1>
    <a href="/acts/first">${artist.name}</a><p class="more">More to come.</p></main></body>`;
  const binding = {
    version: 1,
    bindingId: "fixture",
    revision: 1,
    editionYear: 2027,
    origin,
    entryPath: "/edition",
    documentPaths: ["/edition"],
  };
  const capture = { url, body, format: "html", observedAt: new Date(Date.now() - 1000) };
  const source = () => db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  const scope = { sourceId, editionId };
  return {
    festival,
    artist,
    origin,
    url,
    body,
    binding,
    source,
    scope,
    captures: [{ ...capture, observedAt: capture.observedAt.toISOString() }],
    recipe: (revision) => linkedLineupProgram(festival.slug, locators, revision),
  };
}

test("a program is checked and stored once under its own number", async () => {
  const { scope, binding, recipe } = await addSource();
  const pair = { binding, recipe: recipe(2), draftRevision: 2 };
  assert.equal(await status({ operation: "validate", binding, recipe: recipe(2) }), 422);
  assert.deepEqual(await answer({ operation: "validate", ...pair }), { revision: 2 });
  const registration = { operation: "register", ...scope, ...pair };
  assert.equal(await status(registration, { headers: foreign }), 403);
  assert.equal(await status({ ...registration, actorId: "forged" }), 400);
  assert.equal(await status({ ...registration, recipe: { ...recipe(2), version: 1 } }), 422);
  assert.equal(await status(registration), 201);
  assert.equal(await status(registration), 409);
});

const yearProgram = {
  version: 2,
  recipeId: "fixture-program",
  revision: 1,
  engine: "quickjs-wasm-v1",
  source: `function parse(input) {
    return { year: input.editionYear, text: input.documents[0].body.includes("First Crew") };
  }`,
};

test("a preview runs the stored program on the given page of its source", async () => {
  const { scope, binding, captures } = await addSource();
  await registerOnce(db, { ...scope, actorId }, { binding, recipe: yearProgram });
  const preview = { operation: "preview", sourceId: scope.sourceId, revision: 1, captures };
  assert.equal(await status(preview, { by: anonymous }), 401);
  const value = { year: 2027, text: true };
  assert.deepEqual(await answer(preview), {
    status: "parsed",
    programSha256: createHash("sha256").update(yearProgram.source).digest("hex"),
    value,
  });
  const elsewhere = [{ ...captures[0], url: "https://foreign.example.test/edition" }];
  assert.equal(await status({ ...preview, captures: elsewhere }), 422);
});

test("a preview accepts a page of ten megabytes and no larger one", async () => {
  const { scope, binding, captures } = await addSource();
  await registerOnce(db, { ...scope, actorId }, { binding, recipe: yearProgram });
  const preview = { operation: "preview", sourceId: scope.sourceId, revision: 1 };
  // A control character takes six bytes in JSON.
  const body = captures[0].body.padEnd(1_048_576, "\u0001").padEnd(10_485_760);
  const full = await answer({ ...preview, captures: [{ ...captures[0], body }] });
  assert.deepEqual(full.value, { year: 2027, text: true });
  const larger = [{ ...captures[0], body: `${body} ` }];
  assert.equal(await status({ ...preview, captures: larger }), 413);
});

test("a preview of several pages needs them in the order of the program", async () => {
  const { scope, binding, captures, origin } = await addSource();
  const paths = ["/one", "/two", "/three", "/four"];
  const pageSequence = {
    maxPages: 5,
    routes: paths.map((item) => ({ path: item, format: "html" })),
    discovery: `function parse({documents}) {
      return {next: documents.length > 1 ? [] : ${JSON.stringify(paths)}.map(path => ({parent: 0, path}))};
    }`,
  };
  const recipe = {
    ...yearProgram,
    source: "function parse({documents}){return {count:documents.length}}",
    verification: "function parse({documents:d}){return {last:d[d.length-1].url}}",
  };
  const draft = { binding: { ...binding, pageSequence }, recipe };
  await registerOnce(db, { ...scope, actorId }, draft);
  const pages = paths.map((item) => ({ ...captures[0], url: origin + item }));
  const preview = { operation: "preview", sourceId: scope.sourceId, revision: 1 };
  const parsed = await answer({ ...preview, captures: [...captures, ...pages] });
  assert.deepEqual(parsed.value, { count: 5 });
  assert.equal(parsed.verification.value.last, `${origin}/four`);
  const reversed = [...captures, ...pages.toReversed()];
  assert.equal(await status({ ...preview, captures: reversed }), 422);
});

/** A source whose first program is selected, and the targets that select its programs. */
async function selectedSource() {
  const fixture = await addSource();
  const { scope, binding, recipe, body } = fixture;
  const targetOf = (revision) =>
    programTarget(
      db,
      { ...scope, actorId },
      { binding, recipe: recipe(revision) },
      body,
      authority,
    );
  // A line-up program follows another one with its authority, so a fixture stores the first selection.
  await selectProgram(db, { ...scope, actorId }, { binding, recipe: recipe(1) }, body, authority);
  const select = (expectedGeneration, target, reason = "Check fixture revision") => ({
    operation: "select",
    sourceId: scope.sourceId,
    expectedGeneration,
    reason,
    target,
  });
  const selection = async () => {
    const response = await send({ operation: "selection", sourceId: scope.sourceId });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return (await response.json()).selection;
  };
  return { ...fixture, targetOf, select, selection };
}

test("two programs are compared on the same page", async () => {
  const { scope, captures, targetOf, artist } = await selectedSource();
  await targetOf(2);
  const { sourceId } = scope;
  const preview = await answer({ operation: "preview", sourceId, revision: 1, captures });
  assert.deepEqual(preview.value.candidate.lineup, [artist.name]);
  const comparison = await answer({
    operation: "compare",
    sourceId,
    revisions: { before: 1, after: 2 },
    input: { mode: "shared", captures },
  });
  assert.equal(comparison.captureMode, "shared");
});

test("a selection needs evidence of this edition, the current state and a reason", async () => {
  const { targetOf, select, selection, captures, body } = await selectedSource();
  const target = await targetOf(2);
  const otherYear = [{ ...captures[0], body: body.replaceAll("2027", "2026") }];
  assert.equal(await status(select(1, { ...target, captures: otherYear })), 409);
  assert.equal(await status(select(1, { revision: 2, captures })), 400);
  assert.deepEqual(await refusal(select(0, target)), [
    409,
    "Recipe activation has changed or is unchanged",
  ]);
  assert.deepEqual(await refusal(select(1, target, " ")), [
    422,
    "Recipe activation requires a concise audit reason",
  ]);
  assert.deepEqual(await selection(), { revision: 1, generation: 1 });
});

test("a program is selected, rolled back and deselected without work for the source", async () => {
  const { scope, source, targetOf, select, selection } = await selectedSource();
  const before = await source();
  const counts = () =>
    Promise.all([db.catalogPlaylistRefresh.count(), db.ingestionAttempt.count()]);
  const work = await counts();
  const second = select(1, await targetOf(2));
  await answer(second);
  const { receipt } = await answer({ ...second, operation: "selectionReceipt" });
  assert.equal(receipt.revision, 2);
  await answer(select(2, await targetOf(1), "Rollback fixture"));
  assert.deepEqual(await selection(), { revision: 1, generation: 3 });
  await answer(select(3, null, "Deselect the fixture"));
  assert.deepEqual(await selection(), { revision: null, generation: 4 });
  const { legacyReviewAfter } = before;
  assert.deepEqual({ ...(await source()), legacyReviewAfter }, before);
  assert.deepEqual(await counts(), work);
  const changed = { resourceKey: scope.sourceId, action: "importer.recipe.selection.changed" };
  assert.equal(await db.adminAuditEntry.count({ where: changed }), 4);
});

/** Lets the worker read the page once. The result waits for a review. */
async function observe({ scope, url, body }) {
  const nextRunAt = new Date(Date.now() - 10_000);
  await db.festivalSource.update({ where: { id: scope.sourceId }, data: { nextRunAt } });
  const lease = { ...scope, owner: randomUUID(), ttlMs: 120_000 };
  const claim = await claimRecipeSourceLease(databaseOf(db), lease);
  assert.ok(claim);
  const run = { trigger: "MANUAL", sourceCommit: "a".repeat(40) };
  const result = await executeDueRecipe(databaseOf(db), claim, run, () => async (address) => {
    assert.equal(address, url);
    return new Response(body, { headers: { "Content-Type": "text/html; charset=UTF-8" } });
  });
  assert.deepEqual(result, { status: "reviewPending" });
  const pending = { operation: "pending", sourceId: scope.sourceId };
  const { candidates } = await answer(pending);
  const [{ id: candidateId, decidable }, ...others] = candidates;
  assert.deepEqual(others, []);
  const read = () => answer({ operation: "candidate", candidateId });
  return { candidateId, decidable, read, pending };
}

test("an administrator approves an observed line-up, and a repeated approval returns it", async () => {
  const fixture = await selectedSource();
  const { artist, body } = fixture;
  const { candidateId, decidable, read, pending } = await observe(fixture);
  assert.equal(decidable, true);
  const candidate = await read();
  assert.equal(candidate.status, "pendingMatch");
  assert.ok(!JSON.stringify(candidate).includes(body));
  const approval = (billingText) => ({
    operation: "approveLineup",
    candidateId,
    intent: {
      captureId: candidate.captureId,
      manifestSha256: candidate.manifestSha256,
      artists: [{ billingText, artistId: artist.id, identitySha256: null }],
    },
  });
  assert.equal(await status(approval("Unproven Crew")), 409);
  const receipt = await answer(approval(artist.name));
  assert.deepEqual([receipt.status, receipt.publicationId], ["approved", null]);
  assert.deepEqual(await answer(approval(artist.name)), receipt);
  assert.deepEqual(await answer(pending), { candidates: [] });
  assert.equal((await read()).status, "approved");
});

test("an observation of a deselected program is closed once", async () => {
  const fixture = await selectedSource();
  const { candidateId, read, pending } = await observe(fixture);
  await answer(fixture.select(1, null, "Roll back the pending observation"));
  const stale = await read();
  assert.equal(stale.status, "pendingBlocked");
  assert.equal(stale.supersession.expectedGeneration, 2);
  const close = {
    operation: "supersede",
    candidateId,
    intent: { ...stale.supersession, reason: "Dispose the observation from generation one" },
  };
  assert.equal(await status({ ...close, candidateId: "another-candidate" }), 409);
  const receipt = await answer(close);
  assert.equal(receipt.status, "superseded");
  assert.deepEqual(await answer(close), receipt);
  assert.deepEqual(await answer(pending), { candidates: [] });
  assert.equal((await read()).auditId, receipt.auditId);
});

const moveOf = ({ scope, url }) => ({
  operation: "moveSource",
  ...scope,
  expectedUrl: url,
  url: `${url}/moved`,
  reason: "The organizer moved the page",
});

test("a source moves after its recipe is deselected, and not to a known address", async () => {
  const fixture = await selectedSource();
  const { festival, scope, url, select, source } = fixture;
  const move = moveOf(fixture);
  await observe(fixture);
  assert.deepEqual(await refusal(move), [409, "Deselect the recipe before moving its source"]);
  await answer(select(1, null, "Deselect before the move"));
  const taken = `${url}/taken`;
  await answer({
    operation: "registerSource",
    festivalSlug: festival.slug,
    editionId: scope.editionId,
    url: taken,
    refreshPolicy: "weekly",
    reason: "The organizer opened a second page",
  });
  assert.deepEqual(await refusal({ ...move, url: taken }), [
    409,
    "Another source of the festival has this address",
  ]);
  // The last check ended in review, and a deselected source is never claimed again.
  assert.ok((await source()).reviewPinId);
  assert.equal((await answer(move)).url, move.url);
  const retire = { operation: "retireSource", ...scope, reason: "The second page replaces it" };
  assert.deepEqual(await refusal({ ...retire, expectedUrl: url }), [
    409,
    "No source has this ID, edition and address",
  ]);
  await answer({ ...retire, expectedUrl: move.url });
  assert.equal((await source()).enabled, false);
});

test("a command that lost against a change at the same time can be repeated", async () => {
  const fixture = await addSource();
  const move = moveOf(fixture);
  const where = { id: fixture.scope.sourceId };
  const { raced } = await db.$transaction(async (tx) => {
    await tx.festivalSource.update({ where, data: { cadenceSeconds: 604_800 } });
    const raced = refusal(move);
    while (!(await waitingLocks(tx)).length) await new Promise((done) => setTimeout(done, 5));
    return { raced };
  });
  assert.deepEqual(await raced, [
    409,
    "A concurrent change stopped this request. Check the current state and repeat it",
  ]);
  assert.equal((await answer(move)).url, move.url);
});

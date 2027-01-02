// The automation administrator decides the line-up that an import event names.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { database } from "../lib/database.ts";
import { databaseOf } from "./support/prisma-client.mjs";
import { db } from "./support/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  prepareRecipeImportEvent,
  readRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { operatorRequest } from "./support/operator-route.ts";
import { selectProgram, storeRetiredCardDraft } from "./support/program-selection.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
  datedLineupProgram,
} from "./support/recipe-lineup-cards.ts";
import { adminClient, callRoute, operatorClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const path = "/api/admin/importer-recipes";
// Loads the handler, so that this time does not count for the first test.
await callRoute(path);
let reviewer;
let reviewerId;
test.before(async () => {
  await operatorClient();
  const account = await adminClient();
  reviewer = account.client;
  reviewerId = account.user.id;
});
test.after(() => db.$disconnect());

const inspect = (event) => ({ operation: "inspectLineupEvent", event });
const approve = (event, proofSha256) => ({ operation: "approveLineupEvent", event, proofSha256 });
const blocked = async (command) => {
  const { status, reason } = await operatorRequest(command, 3);
  assert.equal(status, "blocked");
  return reason;
};
const [startDate, endDate] = ["2027-08-20", "2027-08-22"];

/** A festival with one announced artist, whose page a selected program reads. */
async function lineupFixture() {
  const key = randomUUID();
  const origin = `https://lineup-${key}.example.test`;
  const binding = { ...datedLineupFixtureBinding, origin };
  const url = origin + binding.entryPath;
  const page = (cards) => datedLineupFixtureHtml(cards).replace(datedLineupFixtureUrl, url);
  const festival = await db.festival.create({
    data: {
      slug: `lineup-event-${key}`,
      name: "Scoped Lineup Event Fixture",
      country: "Switzerland",
      countryCode: "CH",
      officialUrl: origin,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      recordState: "CURRENT",
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      completeness: "PARTIAL",
      status: "PARTIAL",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date("2026-01-01"),
    },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      editionId: edition.id,
      editionYear: 2027,
      url,
      strategies: ["json_ld_event"],
      parserKey: "json_ld_event",
      refreshPolicy: "weekly",
      cadenceSeconds: 604_800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  const addArtist = (role, data) =>
    db.artist.create({
      data: { slug: `${role}-${key}`, name: `${role} ${key}`, recentSetlists: [], ...data },
    });
  const linked = (role) =>
    addArtist(role, {
      freshness: {},
      identityState: "LINKED",
      identities: { create: { provider: "spotify", externalId: `${role}-${key}` } },
    });
  const existing = await addArtist("existing", {
    freshness: {},
    identityState: "UNRESOLVED",
    appearances: { create: { editionId: edition.id, billing: "LINEUP", position: 0 } },
  });
  const addition = await linked("addition");
  const scope = { sourceId: source.id, editionId: edition.id, actorId: OPERATOR_ID };
  const cardWitness = await storeRetiredCardDraft(db, scope, binding, datedLineupFixtureRecipe);
  const draft = { binding, recipe: datedLineupProgram(festival.slug) };
  const activation = await selectProgram(db, scope, draft, page([existing]), { cardWitness });

  /** The worker reads a page with these artists. Returns the event for the review. */
  const observe = async (...artists) => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const lease = { ...scope, owner: randomUUID(), ttlMs: 120_000 };
    const claim = await claimRecipeSourceLease(databaseOf(db), lease);
    assert.ok(claim);
    const run = { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) };
    const result = await executeDueRecipe(databaseOf(db), claim, run, () => async (target) => {
      assert.equal(target, url);
      const headers = { "content-type": "text/html" };
      const response = new Response(page(artists), { headers });
      return Object.defineProperty(response, "url", { value: url });
    });
    assert.deepEqual(result, { status: "reviewPending" });
    const outbox = await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId);
    return lineupReviewEvent.parse((await prepareRecipeImportEvent(databaseOf(db), outbox)).event);
  };
  const work = async () => {
    const publication = { festivalSlug: festival.slug };
    return [
      await db.catalogPublication.count({ where: publication }),
      await db.catalogPlaylistRefresh.count({ where: { publication } }),
      await db.ingestionNotificationOutbox.count({ where: { publication } }),
    ];
  };
  const removeCaptures = () =>
    db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
  return {
    festival,
    edition,
    source,
    scope,
    activation,
    existing,
    addition,
    linked,
    observe,
    work,
    removeCaptures,
  };
}
const readAudit = (id) => db.adminAuditEntry.findUniqueOrThrow({ where: { id } });
const approvals = (...events) =>
  db.adminAuditEntry.count({
    where: {
      target: { in: events.map(({ candidateId }) => candidateId) },
      action: "ingestion.recipe.approve-lineup",
    },
  });

test("an event is decided by the automation administrator with its exact proof only", async () => {
  const { existing, observe } = await lineupFixture();
  const event = await observe(existing);
  const editor = (await adminClient("EDITOR")).client;
  for (const client of [reviewer, editor])
    for (const command of [inspect(event), approve(event, "a".repeat(64))])
      assert.equal((await client.json(path, "POST", command)).status, 403);
  assert.equal(await blocked(inspect({ ...event, eventId: "a".repeat(64) })), "eventMismatch");
  const withoutProof = { operation: "approveLineupEvent", event };
  assert.equal((await operatorRequest(withoutProof, 3)).error, "Invalid recipe request.");
});

test("an unchanged line-up is approved once without a publication", async () => {
  const { edition, source, activation, existing, observe, work } = await lineupFixture();
  const event = await observe(existing);
  const { status, binding, proof } = await operatorRequest(inspect(event));
  assert.equal(status, "ready");
  const { generation } = activation;
  assert.deepEqual(binding, { editionId: edition.id, editionYear: 2027, revision: 2, generation });
  assert.equal(proof.sourceUrl, source.url);
  assert.match(proof.proofSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(
    [proof.startDate, proof.endDate, proof.creditCount, proof.action, proof.additions],
    [startDate, endDate, 1, "noChanges", []],
  );
  const approval = approve(event, proof.proofSha256);
  const receipt = await operatorRequest(approval);
  const { auditId } = receipt;
  const decided = { status: "approved", publicationId: null, decisionSource: "lineupEvent" };
  assert.deepEqual(receipt, { ...decided, auditId });
  assert.deepEqual(await operatorRequest(approval), receipt);
  const { metadata } = await readAudit(auditId);
  assert.equal(metadata.lineupEvent.proofSha256, proof.proofSha256);
  assert.deepEqual(await work(), [0, 0, 0]);
});

test("an approved addition joins the line-up after the known artists", async () => {
  const { festival, edition, existing, addition, observe, work } = await lineupFixture();
  const event = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(event));
  assert.deepEqual([proof.action, proof.creditCount], ["additions", 2]);
  const added = { artistId: addition.id, billingText: addition.name };
  assert.deepEqual(proof.additions, [added]);
  const receipt = await operatorRequest(approve(event, proof.proofSha256));
  assert.deepEqual([receipt.status, receipt.decisionSource], ["approved", "lineupEvent"]);
  assert.ok(receipt.publicationId);
  assert.deepEqual(await work(), [1, 1, 1]);
  const roster = await db.lineupEntry.findMany({
    where: { editionId: edition.id },
    orderBy: { position: "asc" },
    select: { artistId: true, billing: true, status: true, position: true },
  });
  const entry = { billing: "LINEUP", status: "ANNOUNCED" };
  assert.deepEqual(roster, [
    { ...entry, artistId: existing.id, position: 0 },
    { ...entry, artistId: addition.id, position: 1 },
  ]);
  const { festivals } = await readCatalog({ database });
  const shown = festivals.find(({ slug }) => slug === festival.slug);
  assert.deepEqual(shown.lineup, [existing.name, addition.name]);
  assert.deepEqual([shown.startDate, shown.endDate], [startDate, endDate]);
});

test("an approval is refused when the name belongs to another artist meanwhile", async () => {
  const { existing, addition, linked, observe, work } = await lineupFixture();
  const event = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(event));
  const other = await linked("replacement");
  const rename = ({ id }, name) => db.artist.update({ where: { id }, data: { name } });
  await rename(addition, `hidden ${addition.name}`);
  await rename(other, addition.name);
  assert.equal(await blocked(approve(event, proof.proofSha256)), "lineupProofChanged");
  assert.deepEqual(await work(), [0, 0, 0]);
});

test("the receipt of a decision outlives the selection and the stored page", async () => {
  const { scope, activation, existing, addition, observe, work, removeCaptures } =
    await lineupFixture();
  const event = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(event));
  const receipt = await operatorRequest(approve(event, proof.proofSha256));
  const reason = "Roll back the approved fixture selection";
  const expectedGeneration = activation.generation;
  await changeRecipeActivation(databaseOf(db), {
    ...scope,
    expectedGeneration,
    reason,
    target: null,
  });
  await removeCaptures();
  assert.deepEqual(await operatorRequest(approve(event, proof.proofSha256)), receipt);
  assert.deepEqual(await operatorRequest(inspect(event)), receipt);
  assert.equal(await blocked(approve(event, "a".repeat(64))), "decisionConflict");
  assert.equal(await approvals(event), 1);
  assert.deepEqual(await work(), [1, 1, 1]);
});

test("the operator sees the approval of an administrator and cannot repeat it", async () => {
  const { existing, addition, observe } = await lineupFixture();
  const event = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(event));
  const identities = { operation: "identities", artistIds: [addition.id] };
  const [{ identitySha256 }] = await operatorRequest(identities);
  const { captureId, manifestSha256 } = proof;
  const artists = [
    { billingText: addition.name, artistId: addition.id, identitySha256 },
    { billingText: existing.name, artistId: existing.id, identitySha256: null },
  ];
  const manual = await reviewer.json(path, "POST", {
    operation: "approveLineup",
    candidateId: event.candidateId,
    intent: { captureId, manifestSha256, artists },
  });
  assert.equal(manual.status, 200);
  const decision = await manual.json();
  assert.equal((await readAudit(decision.auditId)).actorId, reviewerId);
  const seen = await operatorRequest(inspect(event));
  assert.deepEqual(seen, { ...decision, decisionSource: "administrator" });
  assert.equal(await blocked(approve(event, proof.proofSha256)), "attemptNotCurrent");
});

test("a rejected observation is no longer current", async () => {
  const { existing, addition, observe } = await lineupFixture();
  const event = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(event));
  const rejected = await reviewer.json(path, "POST", {
    operation: "reject",
    candidateId: event.candidateId,
    captureId: proof.captureId,
    manifestSha256: proof.manifestSha256,
    reason: "insufficientEvidence",
  });
  assert.equal((await rejected.json()).status, "rejected");
  assert.equal(await blocked(inspect(event)), "attemptNotCurrent");
  assert.equal(await blocked(approve(event, proof.proofSha256)), "attemptNotCurrent");
});

test("neither an older observation nor one without its page is approved", async () => {
  const { existing, addition, observe, removeCaptures } = await lineupFixture();
  const older = await observe(addition, existing);
  const { proof: olderProof } = await operatorRequest(inspect(older));
  const latest = await observe(addition, existing);
  const { proof } = await operatorRequest(inspect(latest));
  assert.equal(await blocked(approve(older, olderProof.proofSha256)), "attemptNotCurrent");
  await removeCaptures();
  assert.equal(await blocked(approve(latest, proof.proofSha256)), "replayUnavailable");
  assert.equal(await approvals(older, latest), 0);
});

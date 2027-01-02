import { databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { addSeparateArtist } from "../lib/catalog/new-artist.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import { db } from "./support/db.ts";
import { verifyDispatchEvent } from "../lib/ingestion/import-events.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { changeRecipeActivation } from "../lib/ingestion/recipes/activation.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import {
  lineupReviewEvent,
  readRecipeImportEvent,
  type LineupReviewEvent,
  prepareRecipeImportEvent,
} from "../lib/ingestion/recipes/import-event.ts";
import { inspectStagedRecipeReview } from "../lib/ingestion/recipes/review-preflight.ts";
import { reviewRecipeLineupEvent } from "../lib/ingestion/recipes/review-lineup.ts";
import { lineupApprovalAction } from "../lib/ingestion/recipes/review-receipt.ts";
import { dropCaptureBodies } from "./support/capture-bodies.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { selectProgram } from "./support/program-selection.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.after(() => db.$disconnect());

const startDate = "2027-08-07";
const endDate = "2027-08-08";
const entryPath = "/lineup/";
const continuationText = "More to come!";

async function continuationFixture(t: TestContext, caseLabel: string) {
  t.mock.method(globalThis, "fetch", async () => assert.fail("Unexpected external request"));
  // A hyphen-delimited UUID segment can look like an edition year in a billed name.
  const suffix = randomUUID().replaceAll("-", "");
  const slug = `continuation-${caseLabel}-${suffix}`;
  const origin = `https://${slug}.example.test`;
  const url = origin + entryPath;
  const whereNames = ["zulu", "alfa"].map((key) => ({
    key,
    name: `Continuation New ${caseLabel} ${key} ${suffix}`,
    slug: `continuation-new-${caseLabel}-${key}-${suffix}`,
    path: `/acts/${key}/`,
  }));
  const binding = {
    version: 1,
    bindingId: "continuation-fixture",
    revision: 1,
    origin,
    entryPath,
    documentPaths: [entryPath],
    editionYear: 2027,
    lineupPage: "excerpt",
  };
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: {},
  });
  const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Continuation fixture",
      country: "Germany",
      countryCode: "DE",
      officialUrl: origin,
      genres: [],
    },
  });
  const edition = await db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: binding.editionYear,
      recordState: "CURRENT",
      startDate: new Date(startDate),
      endDate: new Date(endDate),
      status: "PARTIAL",
      completeness: "PARTIAL",
      ticketStatus: "AVAILABLE",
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
      refreshPolicy: "weekly",
      cadenceSeconds: 604800,
      enabled: true,
      configurationBackfilledAt: new Date(),
    },
  });
  t.after(async () => {
    await db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } });
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: source.id } } });
    await db.operationalState.deleteMany({
      where: {
        key: { startsWith: "import-event-recipe-" },
        payload: { path: ["sourceId"], equals: source.id },
      },
    });
  });
  const createArtist = (name: string, artistSlug: string, aliases: string[] = []) =>
    db.artist.create({
      data: {
        name,
        slug: artistSlug,
        aliases,
        identityState: "UNRESOLVED",
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
  const rosterArtists = await Promise.all(
    ["Opening", "Closing", "Omitted"].map((key) =>
      createArtist(`Continuation ${key} ${suffix}`, `continuation-${key.toLowerCase()}-${suffix}`),
    ),
  );
  await db.lineupEntry.createMany({
    data: rosterArtists.map((artist, index) => ({
      editionId: edition.id,
      artistId: artist.id,
      billing: "LINEUP",
      position: index * 2,
    })),
  });
  const festivalKey = `${slug}:${edition.year}`;
  await db.notificationPreference.create({
    data: {
      userId: actor.id,
      festivalId: festivalKey,
      channel: "WEB_PUSH",
      eventType: "ARTIST_ADDED",
    },
  });

  const names = whereNames.map(({ name }) => name);
  const render = (rows: { name: string; path: string }[]) =>
    `<head><link rel="canonical" href="${url}"></head>` +
    '<p class="date-banner">07. &amp; 08. August 2027 | at the venue</p>' +
    '<section class="current"><div><h2>Lineup 2027</h2></div><div class="artists">' +
    rows.map(({ name, path }) => `<a href="${path}"><span>${name}</span></a>`).join("") +
    `</div><p class="continuation">${continuationText}</p></section>`;
  const original = [
    { name: rosterArtists[1].name, path: "/acts/closing/" },
    { name: rosterArtists[0].name, path: "/acts/opening/" },
  ];
  const changedBody = render([whereNames[0], original[0], whereNames[1], original[1]]);
  const scope = { sourceId: source.id, editionId: edition.id, actorId: actor.id };
  const recipe = linkedLineupProgram(slug, {
    scope: ".current",
    heading: "h2",
    date: ".date-banner",
    continuation: ".continuation",
  });
  const select = (body: string) =>
    selectProgram(db, scope, { binding, recipe }, body, {
      artistPathPrefix: "/acts/",
      continuationText,
    });

  const observe = async (body: string) => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const outcome = await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
      () => async (target, options) => {
        assert.equal(target, url);
        assert.equal(options?.redirect, "manual");
        const response = new Response(body, { headers: { "content-type": "text/html" } });
        return Object.defineProperty(response, "url", { value: url });
      },
    );
    return { outcome, queue: await readRecipeImportEvent(databaseOf(db), claim.pin.attemptId) };
  };
  const stage = async () => {
    const { outcome, queue } = await observe(changedBody);
    assert.deepEqual(outcome, { status: "reviewPending" });
    assert(queue);
    const { event } = await prepareRecipeImportEvent(databaseOf(db), queue);
    const ready = lineupReviewEvent.parse(event);
    assert.deepEqual(await verifyDispatchEvent(databaseOf(db), ready), {
      ready: true,
      obsolete: false,
    });
    return ready;
  };
  const inspect = (event: LineupReviewEvent, actorId = OPERATOR_ID) =>
    reviewRecipeLineupEvent(databaseOf(db), { operation: "inspectLineupEvent", actorId, event });
  const approve = (event: LineupReviewEvent, proofSha256: string) =>
    reviewRecipeLineupEvent(databaseOf(db), {
      operation: "approveLineupEvent",
      actorId: OPERATOR_ID,
      event,
      proofSha256,
    });

  const roster = () =>
    db.lineupEntry.findMany({ where: { editionId: edition.id }, orderBy: { position: "asc" } });
  const created = () =>
    db.artist.findMany({
      where: { name: { in: names } },
      include: { identities: true, links: true },
    });
  const effects = () =>
    Promise.all([
      db.catalogPublication.count({ where: { festivalSlug: slug } }),
      db.catalogPlaylistRefresh.count({ where: { festivalSlug: slug } }),
      db.ingestionNotificationOutbox.count({ where: { publication: { festivalSlug: slug } } }),
      db.notificationEvent.count({ where: { festivalId: festivalKey } }),
      db.editionProvenance.count({ where: { editionId: edition.id } }),
    ]);

  return {
    actor,
    approve,
    changedBody,
    created,
    createArtist,
    edition,
    effects,
    festivalKey,
    inspect,
    names,
    observe,
    roster,
    scope,
    select,
    stage,
    whereNames,
  };
}

test("a native partial announcement appends new canonical names once and keeps omitted positions", async (t) => {
  const fixture = await continuationFixture(t, "apply");
  const before = await fixture.roster();
  const unchanged = [0, 0, 0, 0, 0];
  const selection = await fixture.select(fixture.changedBody);
  const event = await fixture.stage();
  assert.throws(() => fixture.inspect(event, fixture.actor.id), /require the operator/);
  const { candidateId } = event;
  const pending = await inspectStagedRecipeReview(databaseOf(db), {
    candidateId,
    actorId: fixture.actor.id,
  });
  assert(pending.status === "pendingMatch");
  assert.equal(pending.lineupPage, "excerpt");
  const plan = await fixture.inspect(event);
  assert(plan.status === "ready");
  assert.equal(plan.proof.action, "additions");
  assert.equal(plan.proof.coverage, "partial");
  assert.equal(plan.proof.startDate, startDate);
  assert.equal(plan.proof.endDate, endDate);
  assert.equal(plan.proof.creditCount, 4);
  const advertised = plan.proof.additions.filter((credit) => "officialActPath" in credit);
  assert.deepEqual(
    advertised,
    fixture.whereNames.map(({ name, path }) => ({
      billingText: name,
      officialActPath: path,
      ownerCount: 0,
    })),
  );
  assert(advertised.every((credit) => !("artistId" in credit)));
  assert.deepEqual(await fixture.inspect(event), plan);
  assert.deepEqual(await fixture.created(), []);
  assert.deepEqual(await fixture.roster(), before);
  assert.deepEqual(await fixture.effects(), unchanged);
  assert.deepEqual(await fixture.approve(event, "e".repeat(64)), {
    status: "blocked",
    reason: "lineupProofChanged",
  });

  const receipt = await fixture.approve(event, plan.proof.proofSha256);
  assert(receipt.status === "approved" && receipt.publicationId);
  assert.equal(receipt.decisionSource, "lineupEvent");
  assert.deepEqual(await fixture.approve(event, plan.proof.proofSha256), receipt);
  const artists = new Map((await fixture.created()).map((artist) => [artist.name, artist]));
  assert.equal(artists.size, 2);
  const appended = fixture.whereNames.map(({ name, slug }) => {
    const artist = artists.get(name);
    assert(artist);
    assert.equal(artist.slug, slug);
    assert.equal(artist.identityState, "UNRESOLVED");
    assert.deepEqual(artist.identities, []);
    assert.deepEqual(artist.links, []);
    return artist.id;
  });
  const roster = await fixture.roster();
  assert.deepEqual(roster.slice(0, 3), before);
  assert.deepEqual(
    roster
      .slice(3)
      .map(({ artistId, billing, position, status }) => ({ artistId, billing, position, status })),
    appended.map((artistId, index) => ({
      artistId,
      billing: "LINEUP",
      position: 5 + index,
      status: "ANNOUNCED",
    })),
  );
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: receipt.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(publication.fields, ["lineup"]);
  assert.deepEqual(publication.affectedArtistIds, [...appended].sort());
  assert.equal(publication.playlistRefresh?.status, "PENDING");
  assert.equal(publication.playlistRefresh?.attempts, 0);
  assert.equal(publication.notificationOutbox.length, 2);
  assert.deepEqual(
    (await db.festivalEdition.findUniqueOrThrow({ where: { id: fixture.edition.id } }))
      .sourceUpdatedAt,
    new Date(plan.proof.observedAt),
  );
  const audit = await db.adminAuditEntry.findMany({
    where: { action: lineupApprovalAction, target: event.candidateId },
  });
  assert.deepEqual(
    audit.map(({ id }) => id),
    [receipt.auditId],
  );
  const metadata = audit[0].metadata as {
    lineupEvent: { newArtists: unknown; additions: unknown };
  };
  assert.deepEqual(metadata.lineupEvent.newArtists, advertised);
  assert.deepEqual(
    metadata.lineupEvent.additions,
    fixture.names.map((billingText, index) => ({ artistId: appended[index], billingText })),
  );

  await drainIngestionNotificationOutbox(databaseOf(db));
  await drainIngestionNotificationOutbox(databaseOf(db));
  const notifications = await db.notificationEvent.findMany({
    where: { festivalId: fixture.festivalKey },
    include: { deliveries: { where: { userId: fixture.actor.id } } },
  });
  assert.equal(notifications.length, 2);
  for (const notification of notifications) {
    assert.equal(notification.type, "ARTIST_ADDED");
    assert.equal(notification.artistId, null);
    assert.deepEqual(
      notification.deliveries.map(({ userId, status }) => ({ userId, status })),
      [{ userId: fixture.actor.id, status: "PENDING" }],
    );
  }
  const effects = [1, 1, 2, 2, 1];
  assert.deepEqual(await fixture.effects(), effects);

  const next = await fixture.stage();
  const unchangedPlan = await fixture.inspect(next);
  assert(unchangedPlan.status === "ready" && unchangedPlan.proof.action === "noChanges");
  assert.deepEqual(unchangedPlan.proof.additions, []);
  const noOp = await fixture.approve(next, unchangedPlan.proof.proofSha256);
  assert(noOp.status === "approved" && noOp.publicationId === null);
  assert.notEqual(noOp.auditId, receipt.auditId);
  assert.deepEqual(await dropCaptureBodies(db, plan.proof.captureId), { count: 2 });
  await changeRecipeActivation(databaseOf(db), {
    ...fixture.scope,
    expectedGeneration: selection.generation,
    reason: "Exercise the terminal recipe event across rollback",
    target: null,
  });
  assert.deepEqual(await fixture.inspect(event), receipt);
  assert.deepEqual(await fixture.approve(event, plan.proof.proofSha256), receipt);
  assert.deepEqual(await fixture.approve(event, "e".repeat(64)), {
    status: "blocked",
    reason: "decisionConflict",
  });
  assert.deepEqual(await fixture.roster(), roster);
  assert.deepEqual(await fixture.effects(), effects);
});

test("additions that end a complete record keep a valid receipt for later reviews", async (t) => {
  const fixture = await continuationFixture(t, "complete");
  const { id } = fixture.edition;
  await db.festivalEdition.update({ where: { id }, data: { completeness: "COMPLETE" } });
  await fixture.select(fixture.changedBody);
  const event = await fixture.stage();
  const ready = await fixture.inspect(event);
  assert(ready.status === "ready");
  const receipt = await fixture.approve(event, ready.proof.proofSha256);
  assert(receipt.status === "approved" && receipt.publicationId);
  const { fields } = await db.catalogPublication.findUniqueOrThrow({
    where: { id: receipt.publicationId },
  });
  assert.deepEqual(fields, ["lineup", "completeness"]);
  assert.deepEqual(await fixture.approve(event, ready.proof.proofSha256), receipt);
  const { candidateId } = event;
  const staged = await inspectStagedRecipeReview(databaseOf(db), {
    candidateId,
    actorId: fixture.actor.id,
  });
  assert.equal(staged.status, "approved");
  const next = await fixture.inspect(await fixture.stage());
  assert(next.status === "ready", JSON.stringify(next));
  assert.equal(next.proof.action, "noChanges");
});

test("a partial announcement reuses an existing artist whose spelling differs by a trailing dot", async (t) => {
  const fixture = await continuationFixture(t, "spelling");
  const [variant, unknown] = fixture.whereNames;
  const existing = await fixture.createArtist(`${variant.name}.`, variant.slug);
  await db.artist.update({
    where: { id: existing.id },
    data: {
      identityState: "LINKED",
      identities: { create: { provider: "fixture", externalId: variant.slug } },
    },
  });
  await fixture.select(fixture.changedBody);
  const event = await fixture.stage();
  const ready = await fixture.inspect(event);
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.deepEqual(ready.proof.additions, [
    { artistId: existing.id, billingText: variant.name },
    { billingText: unknown.name, officialActPath: unknown.path, ownerCount: 0 },
  ]);
  const receipt = await fixture.approve(event, ready.proof.proofSha256);
  assert(receipt.status === "approved" && receipt.publicationId);
  const created = await fixture.created();
  assert.deepEqual(
    created.map(({ name }) => name),
    [unknown.name],
  );
  assert.deepEqual(
    (await fixture.roster()).slice(3).map(({ artistId }) => artistId),
    [existing.id, created[0].id],
  );
});

test("a confirmed separate act waits for its line-up entry before the other additions", async (t) => {
  const fixture = await continuationFixture(t, "separate");
  const [near, other] = fixture.whereNames;
  const known = await fixture.createArtist(near.name.replace(" ", " & "), near.slug);
  await fixture.select(fixture.changedBody);
  const event = await fixture.stage();
  const blocked = { status: "blocked", reason: "rosterIdentityNotEstablished" };
  assert.deepEqual(await fixture.inspect(event), blocked);
  const separate = await addSeparateArtist(databaseOf(db), {
    name: near.name,
    separateFrom: [known.slug],
    actorLabel: "operator",
    evidence: "https://official.example/artist",
  });
  assert.deepEqual(await fixture.inspect(event), blocked);

  const credits = await db.lineupEntry.findMany({
    where: { editionId: fixture.edition.id },
    orderBy: { position: "asc" },
    select: { artist: { select: { name: true } } },
  });
  const lineup = credits.map(({ artist }) => artist.name);
  await databaseOf(db).transaction((tx) =>
    publishAdminFestivalChange(tx, {
      actorLabel: "operator",
      change: {
        id: randomUUID(),
        resourceKey: fixture.festivalKey.split(":")[0],
        field: "lineup",
        beforeValue: lineup,
        afterValue: [...lineup, near.name],
        sourceEvidence: null,
        parserRunId: null,
      },
    }),
  );
  const next = await fixture.stage();
  const ready = await fixture.inspect(next);
  assert(ready.status === "ready", JSON.stringify(ready));
  assert.deepEqual(ready.proof.additions, [
    { billingText: other.name, officialActPath: other.path, ownerCount: 0 },
  ]);
  assert.equal((await fixture.approve(next, ready.proof.proofSha256)).status, "approved");
  const added = (await fixture.roster()).slice(3).map(({ artistId }) => artistId);
  const created = await fixture.created();
  assert.deepEqual(added, [separate.id, created.find(({ name }) => name === other.name)?.id]);
});

test("missing continuation, date drift and identity collisions cannot produce a partial publication", async (t) => {
  const fixture = await continuationFixture(t, "blocked");
  const noMarker = fixture.changedBody.replace(continuationText, "Lineup complete");
  const wrongDate = fixture.changedBody.replace("08. August", "09. August");
  await assert.rejects(() => fixture.select(noMarker));
  await assert.rejects(() => fixture.select(wrongDate), /recipeEditionDatesMismatch/);
  await fixture.select(fixture.changedBody);
  for (const [body, failure] of [
    [noMarker, "parser_error"],
    [wrongDate, "recipeEditionDatesMismatch"],
  ] as const) {
    const { outcome, queue } = await fixture.observe(body);
    assert.deepEqual(outcome, { status: "failed", reason: "parser_error" });
    assert.equal(queue?.notice, failure);
    assert.equal(queue && "candidateId" in queue, false);
  }

  const event = await fixture.stage();
  const ready = await fixture.inspect(event);
  assert(ready.status === "ready");
  const where = { id: fixture.edition.id };
  await db.festivalEdition.update({ where, data: { endDate: new Date("2027-08-09") } });
  assert.deepEqual(await fixture.approve(event, ready.proof.proofSha256), {
    status: "blocked",
    reason: "recipeEditionDatesMismatch",
  });
  await db.festivalEdition.update({ where, data: { endDate: new Date(endDate) } });
  assert.deepEqual(await fixture.inspect(event), ready);
  const first = fixture.whereNames[0];
  const nameOwner = await fixture.createArtist("Different canonical name", first.slug);
  const expectBlocked = async () => {
    assert.deepEqual(await fixture.inspect(event), {
      status: "blocked",
      reason: "rosterIdentityNotEstablished",
    });
    assert.deepEqual(await fixture.approve(event, ready.proof.proofSha256), {
      status: "blocked",
      reason: "rosterIdentityNotEstablished",
    });
    assert.deepEqual(await fixture.created(), []);
    assert.deepEqual(await fixture.effects(), [0, 0, 0, 0, 0]);
  };
  await expectBlocked();
  await db.artist.update({
    where: { id: nameOwner.id },
    data: { slug: `other-${first.slug}`, aliases: [first.name.toUpperCase()] },
  });
  await fixture.createArtist("Another different canonical name", `yet-other-${first.slug}`, [
    first.name,
  ]);
  await expectBlocked();
  assert.equal(
    await db.ingestionCandidate.count({ where: { id: event.candidateId, reviewState: "PENDING" } }),
    1,
  );
});

test("failure after canonical creation rolls back artists, roster, publication, and receipt", async (t) => {
  const fixture = await continuationFixture(t, "rollback");
  await fixture.select(fixture.changedBody);
  const event = await fixture.stage();
  const ready = await fixture.inspect(event);
  assert(ready.status === "ready");
  const before = await fixture.roster();
  await db.$executeRaw`
    CREATE FUNCTION fail_continuation_after_creation() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN
      IF NEW."festivalSlug" LIKE 'continuation-rollback-%' THEN
        IF (SELECT count(*) FROM "Artist" WHERE id = ANY(NEW."affectedArtistIds")
            AND name LIKE 'Continuation New rollback %') <> 2 THEN
          RAISE EXCEPTION 'expected two newly created artists before publication';
        END IF;
        RAISE EXCEPTION 'continuation fixture failure after artist creation';
      END IF;
      RETURN NEW;
    END; $$`;
  try {
    await db.$executeRaw`
      CREATE TRIGGER fail_continuation_after_creation BEFORE INSERT ON "CatalogPublication"
      FOR EACH ROW EXECUTE FUNCTION fail_continuation_after_creation()`;
    try {
      await assert.rejects(
        () => fixture.approve(event, ready.proof.proofSha256),
        /continuation fixture failure after artist creation/,
      );
    } finally {
      await db.$executeRaw`DROP TRIGGER fail_continuation_after_creation ON "CatalogPublication"`;
    }
  } finally {
    await db.$executeRaw`DROP FUNCTION fail_continuation_after_creation()`;
  }
  assert.deepEqual(await fixture.created(), []);
  assert.deepEqual(await fixture.roster(), before);
  assert.deepEqual(await fixture.effects(), [0, 0, 0, 0, 0]);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: lineupApprovalAction, target: event.candidateId },
    }),
    0,
  );
  assert.deepEqual(await fixture.inspect(event), ready);
  const receipt = await fixture.approve(event, ready.proof.proofSha256);
  assert(receipt.status === "approved" && receipt.publicationId);
  assert.equal((await fixture.created()).length, 2);
  assert.deepEqual(await fixture.approve(event, ready.proof.proofSha256), receipt);
});

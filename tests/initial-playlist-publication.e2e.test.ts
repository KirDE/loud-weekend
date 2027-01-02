import { databaseOf } from "../lib/database.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "../lib/db.ts";
import {
  publishLockedProgramCandidate,
  publishReviewedRosterAdditions,
} from "../lib/catalog/publication.ts";
import { requestPlaylistRefresh } from "../lib/catalog/playlist-refresh-request.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { readFreshnessEvidence } from "../lib/catalog/freshness.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { catalogSeed } from "./support/catalog.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const sourceCommit = "initial-playlist-test";
test.before(() => seedCatalog(db, catalogSeed));
test.after(() => db.$disconnect());

async function shell() {
  const slug = `first-lineup-${randomUUID()}`;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Initial roster test",
      country: "Poland",
      countryCode: "PL",
      city: "Warsaw",
      officialUrl: `https://${slug}.example.test/`,
      genres: [],
    },
  });
  return db.festivalEdition.create({
    data: {
      festivalId: festival.id,
      year: 2027,
      status: "TBA",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "TBA",
      sourceUpdatedAt: new Date(),
    },
    include: { festival: true },
  });
}

async function observe(edition: Awaited<ReturnType<typeof shell>>, lineup: string[]) {
  const { slug, officialUrl: url } = edition.festival;
  const candidate = proposedCandidate(
    { festivalSlug: slug, url, editionYear: 2027 },
    new Date().toISOString(),
    { lineup, status: "partial", artistListMode: "additive" },
  );
  const { festivals } = await readCatalog({ database: databaseOf(db) });
  const result = evaluateCandidate(
    festivals.find((item) => item.slug === slug)!,
    candidate,
  );
  const attempt = await stageCandidate(db, result, { sourceCommit });
  return { attemptId: attempt.id, result, sourceCommit };
}

test("the first lineup of a new edition queues one playlist refresh, also after a replay", async () => {
  const edition = await shell();
  const first = await observe(edition, ["First Roster Artist"]);
  const publication = await publishStaged(db, first);
  assert.equal(publication?.playlistRefreshRequested, true);
  assert.equal((await publishStaged(db, first))?.id, publication?.id);
  const jobs = await db.catalogPlaylistRefresh.findMany({
    where: { festivalSlug: edition.festival.slug },
  });
  assert.deepEqual(
    jobs.map(({ publicationId, status, attempts }) => ({ publicationId, status, attempts })),
    [{ publicationId: publication!.id, status: "PENDING", attempts: 0 }],
  );
  const unchanged = await observe(edition, ["First Roster Artist"]);
  assert.deepEqual(unchanged.result.changes, []);
});

function withFailingQueue(tx: Prisma.TransactionClient): Prisma.TransactionClient {
  return Object.create(tx, {
    catalogPlaylistRefresh: {
      value: {
        create: async () => {
          throw new Error("injected queue failure");
        },
      },
    },
  });
}

test("a queue insertion failure rolls back roster, provenance and publication", async () => {
  const edition = await shell();
  const first = await observe(edition, [`Rolled Back ${randomUUID()}`]);
  const { recipeCapture } = await db.ingestionAttempt.findUniqueOrThrow({
    where: { id: first.attemptId },
    include: { recipeCapture: true },
  });
  await assert.rejects(
    db.$transaction(async (tx) =>
      publishLockedProgramCandidate(withFailingQueue(tx), {
        ...first,
        captureId: recipeCapture!.id,
        editionId: edition.id,
        notificationEvents: [],
      }),
    ),
    /injected queue failure/,
  );
  const where = { editionId: edition.id };
  assert.equal(await db.lineupEntry.count({ where }), 0);
  assert.equal(await db.editionProvenance.count({ where }), 0);
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: edition.festival.slug } }),
    0,
  );
  const { status } = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.equal(status, "TBA");
});

const act = () =>
  db.artist.create({
    data: {
      slug: `act-${randomUUID()}`,
      name: `Act ${randomUUID()}`,
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });

/** Publish one more act as a signed roster decision does. */
async function decide(
  edition: Awaited<ReturnType<typeof shell>>,
  { failQueue = false, evidence = {}, readable = true } = {},
) {
  const { id } = await act();
  const publication = await db.$transaction(
    (tx) =>
      publishReviewedRosterAdditions(failQueue ? withFailingQueue(tx) : tx, {
        sourceId: `recipe-review:${randomUUID()}`,
        editionId: edition.id,
        editionYear: edition.year,
        festivalSlug: edition.festival.slug,
        lineup: {
          artistIds: [id],
          lineupSource: {
            url: readable ? edition.festival.officialUrl : undefined,
            observedAt: new Date().toISOString(),
          },
        },
        evidence,
      }),
    { isolationLevel: "Serializable" },
  );
  assert(publication);
  return publication;
}

const queuedFor = async ({ festival }: Awaited<ReturnType<typeof shell>>) =>
  (
    await db.catalogPlaylistRefresh.findMany({
      where: { festivalSlug: festival.slug },
      orderBy: { requestedAt: "asc" },
    })
  ).map(({ publicationId, status }) => ({ publicationId, status }));

test("a signed decision queues playlists for the first lineup, not for a later addition", async () => {
  const edition = await shell();
  const first = await decide(edition);
  assert.equal(first.playlistRefreshRequested, true);
  assert.equal((await decide(edition)).playlistRefreshRequested, false);
  assert.deepEqual(await queuedFor(edition), [{ publicationId: first.id, status: "PENDING" }]);
});

test("a signed decision without a page for readers is published without a source note", async () => {
  const edition = await shell();
  assert.deepEqual((await decide(edition, { readable: false })).fields, ["lineup"]);
  assert.equal(await db.editionProvenance.count({ where: { editionId: edition.id } }), 0);
});

test("a signed decision queues nothing for an edition with an earlier lineup or playlist", async () => {
  const cancelled = await shell();
  await db.lineupEntry.create({
    data: {
      editionId: cancelled.id,
      artistId: (await act()).id,
      billing: "LINEUP",
      position: 0,
      status: "CANCELLED",
    },
  });
  const removed = await shell();
  await decide(removed);
  await db.lineupEntry.deleteMany({ where: { editionId: removed.id } });
  const bound = await shell();
  await db.festivalPlaylist.create({
    data: { editionId: bound.id, provider: "spotify", url: `https://playlist.test/${bound.id}` },
  });
  for (const edition of [cancelled, removed, bound]) {
    const before = await queuedFor(edition);
    assert.equal((await decide(edition)).playlistRefreshRequested, false);
    assert.deepEqual(await queuedFor(edition), before);
  }
});

test("a signed first lineup is not published without its playlist job", async () => {
  const edition = await shell();
  await assert.rejects(decide(edition, { failQueue: true }), /injected queue failure/);
  const where = { editionId: edition.id };
  assert.equal(await db.lineupEntry.count({ where }), 0);
  assert.equal(await db.editionProvenance.count({ where }), 0);
  assert.equal(
    await db.catalogPublication.count({ where: { festivalSlug: edition.festival.slug } }),
    0,
  );
});

async function operator(edition: Awaited<ReturnType<typeof shell>>) {
  const actor = await db.user.create({
    data: { email: `operator-${randomUUID()}@example.test`, role: "ADMIN" },
  });
  const { slug: festivalSlug } = edition.festival;
  return {
    request: (editionYear = edition.year) =>
      requestPlaylistRefresh(db, { festivalSlug, editionYear, actor }),
    receipts: () => db.adminAuditEntry.findMany({ where: { actorId: actor.id } }),
    finish: () =>
      db.catalogPlaylistRefresh.updateMany({
        where: { festivalSlug },
        data: { status: "SUCCEEDED" },
      }),
  };
}

test("an operator queues a deferred lineup once and leaves an unfinished job alone", async () => {
  const edition = await shell();
  const first = await decide(edition);
  const deferred = await decide(edition);
  const { request, receipts, finish } = await operator(edition);
  const { id: jobId } = await db.catalogPlaylistRefresh.findUniqueOrThrow({
    where: { publicationId: first.id },
  });

  // A new job would drop the lease of this one, or the time that its provider still has to wait.
  for (const data of [
    { status: "PENDING" },
    { status: "RUNNING", leaseOwner: randomUUID(), leaseExpiresAt: new Date(Date.now() + 60_000) },
    { status: "FAILED", leaseOwner: null, leaseExpiresAt: null, retryAt: new Date("2099-01-01") },
    { status: "FAILED", retryAt: null },
  ] as const) {
    const job = await db.catalogPlaylistRefresh.update({ where: { id: jobId }, data });
    assert.deepEqual(await request(), { status: "waiting", jobId });
    assert.deepEqual(await db.catalogPlaylistRefresh.findUnique({ where: { id: jobId } }), job);
  }
  assert.deepEqual(await receipts(), []);

  await finish();
  const answers = await Promise.all([request(), request()]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), ["queued", "waiting"]);
  assert.equal(answers[0].jobId, answers[1].jobId);
  assert.deepEqual(await queuedFor(edition), [
    { publicationId: first.id, status: "SUCCEEDED" },
    { publicationId: deferred.id, status: "PENDING" },
  ]);
  const [receipt, ...others] = await receipts();
  assert.deepEqual(others, []);
  assert.equal(receipt.action, "PLAYLIST_REFRESH_QUEUED");
  assert.equal(receipt.resourceKey, edition.festival.slug);
  assert.deepEqual(receipt.metadata, {
    editionYear: 2027,
    publicationId: deferred.id,
    jobId: answers[0].jobId,
  });

  await finish();
  assert.deepEqual(await request(), { status: "finished", jobId: answers[0].jobId });
  assert.equal((await queuedFor(edition)).length, 2);
});

test("an operator cannot replace the older job that one provider has not finished", async () => {
  const edition = await shell();
  const first = await decide(edition);
  const { id: jobId } = await db.catalogPlaylistRefresh.findUniqueOrThrow({
    where: { publicationId: first.id },
  });
  const spotifyOnly = await decide(edition, { evidence: { providers: ["spotify"] } });
  await db.catalogPlaylistRefresh.create({
    data: {
      publicationId: spotifyOnly.id,
      festivalSlug: edition.festival.slug,
      status: "SUCCEEDED",
    },
  });
  await decide(edition);
  const { request } = await operator(edition);
  assert.deepEqual(await request(), { status: "waiting", jobId });
});

test("an operator queues only the provider that the finished job left out", async () => {
  const edition = await shell();
  const { slug: festivalSlug } = edition.festival;
  const lineup = await decide(edition, { evidence: { providers: ["spotify"] } });
  const { request, receipts, finish } = await operator(edition);
  await finish();
  const soon = new Date(Date.now() + 60_000);
  const before = await readFreshnessEvidence(databaseOf(db), soon);

  const answers = await Promise.all([request(), request()]);
  assert.deepEqual(answers.map(({ status }) => status).sort(), ["queued", "waiting"]);
  assert.equal(answers[0].jobId, answers[1].jobId);
  const { publication, ...job } = await db.catalogPlaylistRefresh.findUniqueOrThrow({
    where: { id: answers[0].jobId },
    include: { publication: true },
  });
  assert.equal(job.status, "PENDING");
  assert.deepEqual(publication.fields, []);
  assert.deepEqual(publication.evidence, {
    kind: "playlist-request",
    lineupPublicationId: lineup.id,
    providers: ["youtube_music"],
  });
  assert.deepEqual(
    (await receipts()).map(({ metadata }) => metadata),
    [{ editionYear: 2027, publicationId: publication.id, jobId: job.id }],
  );
  // The request is no catalogue change: visitors see no new entry and no new date.
  assert.deepEqual(await readFreshnessEvidence(databaseOf(db), soon), before);

  await finish();
  assert.equal((await request()).status, "finished");
  const next = await decide(edition);
  assert.equal((await request()).status, "queued");
  assert.deepEqual(
    (await queuedFor(edition)).map(({ publicationId }) => publicationId),
    [lineup.id, publication.id, next.id],
  );
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug } }), 3);
});

test("an operator request needs announced artists and a published lineup", async () => {
  const edition = await shell();
  const { request, receipts } = await operator(edition);
  await assert.rejects(request(), { code: "not_found" });
  await decide(edition);
  await assert.rejects(request(2026), { code: "not_found" });
  await db.lineupEntry.updateMany({
    where: { editionId: edition.id },
    data: { status: "CANCELLED" },
  });
  await assert.rejects(request(), { code: "not_found" });

  const imported = await shell();
  await db.lineupEntry.create({
    data: { editionId: imported.id, artistId: (await act()).id, billing: "LINEUP", position: 0 },
  });
  await assert.rejects((await operator(imported)).request(), { code: "catalogue_conflict" });
  assert.deepEqual(await queuedFor(imported), []);
  assert.deepEqual(await receipts(), []);
});

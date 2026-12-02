import { announcementFilters, readPublicAnnouncements } from "../lib/catalog/public-history.ts";
import { collectRoskildeStock } from "../lib/ingestion/adapters/roskilde-stock-transport.ts";
import { ROSKILDE_PRODUCTS_URL } from "../lib/ingestion/adapters/roskilde-stock.ts";
import { TRACK_POLICY_MIGRATION_KEY } from "../lib/catalog/spotify-repertoire.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { Prisma } from "@prisma/client";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
import { seedCatalog } from "./support/seed-catalog.ts";
import {
  publishAdminFestivalChange,
  publishAgentFestivalResolution,
  publishIngestionResult,
} from "../lib/catalog/publication.ts";
import { catalogSeed } from "./support/catalog.ts";
import { createIngestionRun, persistAttempt } from "../lib/ingestion/repository.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { parserSource } from "./support/parser-source.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/(?:test|integration)/i.test(new URL(databaseUrl).pathname))
  throw new Error("A test DATABASE_URL is required");
const db = createPrismaClient();
const execute = promisify(execFile);
const suffix = `${Date.now()}-${process.pid}`;
const createdArtists: string[] = [];
let initialRockharzJobs = 0;

function result(artist: string, overrides: Partial<IngestionResult> = {}): IngestionResult {
  const fetchedAt = new Date().toISOString();
  return {
    schemaVersion: 1,
    festivalSlug: "synthetic-fest",
    sourceUrl: "https://festival.example.test/",
    fetchedAt,
    changes: [{ kind: "artist_added", field: "lineup", after: artist, reviewRequired: false }],
    candidate: {
      schemaVersion: 1,
      festivalSlug: "synthetic-fest",
      sourceUrl: "https://festival.example.test/",
      fetchedAt,
      startDate: "2027-06-10",
      lineup: [artist],
      evidence: [
        {
          field: "lineup",
          sourceUrl: "https://festival.example.test/",
          observedAt: fetchedAt,
          excerpt: artist,
        },
      ],
      warnings: [],
      observedEditionYears: [2027],
    },
    publishable: true,
    reviewReasons: [],
    ...overrides,
  };
}

async function persist(value: IngestionResult, endedAt = new Date(value.fetchedAt)) {
  const run = await createIngestionRun(db, {
    trigger: "TEST",
    sourceCommit: suffix,
    totalSources: 1,
  });
  return persistAttempt(db, {
    runId: run.id,
    festivalSlug: value.festivalSlug,
    requestedUrl: value.sourceUrl,
    finalUrl: value.sourceUrl,
    httpStatus: 200,
    durationMs: 1,
    startedAt: endedAt,
    endedAt,
    result: value,
  });
}

test.before(async () => {
  const rockharz = {
    ...catalogSeed.festivals[0],
    slug: "rockharz",
    name: "Synthetic Rockharz",
    city: "Ballenstedt",
    headliners: [],
    lineup: [],
    startDate: "2027-07-07",
    endDate: "2027-07-10",
  };
  const rfp = JSON.parse(
    await readFile(
      new URL("./fixtures/official-markup/rfp-reviewed-20261103.json", import.meta.url),
      "utf8",
    ),
  );
  const rfpFestival = { ...rockharz, ...rfp, name: "Synthetic Rock for People" };
  const download = {
    ...rockharz,
    slug: "download",
    name: "Synthetic Download",
    headliners: [],
    lineup: [],
    status: "tba" as const,
    startDate: "2027-06-09",
    endDate: "2027-06-13",
  };
  const graspop = {
    ...rockharz,
    slug: "graspop",
    name: "Synthetic Graspop",
    status: "tba" as const,
    startDate: "2027-06-17",
    endDate: "2027-06-20",
  };
  const rfpArtists = [...rfp.headliners, ...rfp.lineup].map((name: string) => ({
    ...catalogSeed.artists[0],
    name,
    slug: name
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, ""),
  }));
  await seedCatalog(db, {
    ...catalogSeed,
    artists: [...catalogSeed.artists, ...rfpArtists],
    festivals: [
      ...catalogSeed.festivals,
      rfpFestival,
      rockharz,
      { ...rockharz, slug: "roskilde", name: "Synthetic Roskilde" },
      { ...rockharz, slug: "idays", name: "Synthetic I-Days" },
      graspop,
      download,
    ],
    editions: [
      ...catalogSeed.editions,
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...rfpFestival,
        recordState: "current" as const,
      },
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...rockharz,
        recordState: "current" as const,
      },
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...rockharz,
        slug: "roskilde",
        recordState: "current" as const,
      },
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...rockharz,
        slug: "idays",
        recordState: "current" as const,
      },
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...download,
        completeness: "tba" as const,
        recordState: "current" as const,
      },
      {
        ...catalogSeed.editions.find((e) => e.recordState === "current")!,
        ...graspop,
        completeness: "tba" as const,
        recordState: "current" as const,
      },
    ],
  });
  // The shared fixture seeder deliberately defaults records to confirmed.
  await db.festivalEdition.updateMany({
    where: { festival: { slug: { in: ["graspop", "download"] } }, recordState: "CURRENT" },
    data: { status: "TBA", completeness: "TBA" },
  });
  initialRockharzJobs = await db.catalogPlaylistRefresh.count({
    where: { festivalSlug: "rockharz" },
  });
});
test.after(async () => {
  await db.catalogPlaylistRefresh.deleteMany({
    where: {
      publication: { sourceId: { startsWith: `ingestion:` } },
      festivalSlug: "synthetic-fest",
    },
  });
  if (createdArtists.length) {
    await db.lineupEntry.deleteMany({ where: { artist: { slug: { in: createdArtists } } } });
    await db.artist.deleteMany({ where: { slug: { in: createdArtists } } });
  }
  await seedCatalog(db, catalogSeed);
  await db.$disconnect();
});

test("publication requires the persisted festival, source and observed edition", async () => {
  const value = result(`Scope verification ${suffix}`);
  const attempt = await persist(value);
  const publicationCount = await db.catalogPublication.count();
  const queueCount = await db.catalogPlaylistRefresh.count();
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: value.festivalSlug }, recordState: "CURRENT" },
  });
  const variants = [
    { ...value, festivalSlug: "rockharz" },
    { ...value, sourceUrl: "https://other.example.test/" },
    { ...value, candidate: { ...value.candidate, observedEditionYears: [2026] } },
  ];
  for (const variant of variants) {
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: variant,
        sourceCommit: suffix,
      }),
      /publication scope does not match/,
    );
  }
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(await db.catalogPublication.count(), publicationCount);
  assert.equal(await db.catalogPlaylistRefresh.count(), queueCount);
  assert.equal(
    await db.lineupEntry.count({
      where: { editionId: edition.id, artist: { name: value.candidate.lineup![0] } },
    }),
    0,
  );
});

test("publication cannot replace the timestamp of a persisted observation", async () => {
  const artist = `Observation time ${suffix}`;
  const value = result(artist);
  const attempt = await persist(value);
  const fetchedAt = "2028-01-01T00:00:00.000Z";
  const variants = [
    { ...value, fetchedAt },
    { ...value, candidate: { ...value.candidate, fetchedAt } },
    { ...value, fetchedAt, candidate: { ...value.candidate, fetchedAt } },
  ];
  const publications = await db.catalogPublication.count();
  const jobs = await db.catalogPlaylistRefresh.count();
  for (const variant of variants) {
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: variant,
        sourceCommit: suffix,
      }),
      /does not match the persisted observation time/,
    );
  }
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
});

test("publication rejects persisted observation times outside completed history", async () => {
  const artist = `Impossible observation ${suffix}`;
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const publications = await db.catalogPublication.count();
  const jobs = await db.catalogPlaylistRefresh.count();
  const now = Date.now();
  const timestampPairs = [
    { fetchedAt: new Date(now - 30_000), endedAt: new Date(now - 60_000) },
    { fetchedAt: new Date(now + 60_000), endedAt: new Date(now + 60_000) },
  ];
  for (const { fetchedAt, endedAt } of timestampPairs) {
    const value = result(artist);
    value.fetchedAt = value.candidate.fetchedAt = fetchedAt.toISOString();
    for (const evidence of value.candidate.evidence) evidence.observedAt = value.fetchedAt;
    const attempt = await persist(value, endedAt);
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      /observation time is later than the completed attempt or current time/,
    );
    const saved = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.equal(saved.reviewState, "PENDING");
  }
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
  const unchanged = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.deepEqual(unchanged.sourceUpdatedAt, edition.sourceUpdatedAt);
});

test("a delayed ticket observation does not backdate the edition", async () => {
  const before = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const newerTime = "2026-09-02T09:00:00.000Z";
  const fetchedAt = "2026-09-02T08:00:00.000Z";
  const ticketStatus = before.ticketStatus === "AVAILABLE" ? "sold_out" : "available";
  const fixture = result("Unused");
  const value: IngestionResult = {
    ...fixture,
    fetchedAt,
    changes: [
      {
        kind: "ticket_status_changed",
        field: "ticketStatus",
        before: before.ticketStatus.toLowerCase(),
        after: ticketStatus,
        reviewRequired: false,
      },
    ],
    candidate: {
      ...fixture.candidate,
      fetchedAt,
      lineup: [],
      ticketStatus,
      evidence: [{ field: "ticketStatus", sourceUrl: fixture.sourceUrl, observedAt: fetchedAt }],
    },
  };
  const attempt = await persist(value);
  await db.festivalEdition.update({
    where: { id: before.id },
    data: { sourceUpdatedAt: new Date(newerTime) },
  });
  try {
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.deepEqual(publication?.fields, ["ticketStatus"]);
    const after = await db.festivalEdition.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(after.ticketStatus.toLowerCase(), ticketStatus);
    assert.equal(after.sourceUpdatedAt.toISOString(), newerTime);
  } finally {
    await db.festivalEdition.update({
      where: { id: before.id },
      data: { ticketStatus: before.ticketStatus, sourceUpdatedAt: before.sourceUpdatedAt },
    });
  }
});

test("commits catalog rows, candidate state, audit snapshot and playlist request together", async () => {
  const artist = `Catalog Transaction ${suffix}`;
  const value = result(artist);
  const attempt = await persist(value);
  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.ok(publication);
  assert.equal(publication.playlistRefreshRequested, true);
  createdArtists.push(
    encodeURIComponent(
      artist
        .toLocaleLowerCase()
        .replace(/[^a-z0-9]+/gi, "-")
        .replace(/^-|-$/g, ""),
    ),
  );

  const stored = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(stored.reviewState, "PUBLISHED");
  assert.equal(stored.catalogueVersion, publication.id);
  const lineup = await db.lineupEntry.findFirst({
    where: {
      edition: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
      artist: { name: artist },
    },
  });
  assert.ok(lineup);
  assert.deepEqual(publication.affectedArtistIds, [lineup.artistId]);
  const [added, untouched] = await Promise.all([
    readPublicAnnouncements(db, announcementFilters({ artist: createdArtists.at(-1) })),
    readPublicAnnouncements(db, announcementFilters({ artist: "sample-artist" })),
  ]);
  assert.deepEqual(
    added.entries.filter(({ slug }) => slug === "synthetic-fest"),
    [
      {
        slug: "synthetic-fest",
        year: publication.editionYear,
        name: "Synthetic Fest",
        officialUrl: value.sourceUrl,
        publishedAt: publication.createdAt.toISOString(),
        categories: ["lineup"],
      },
    ],
  );
  assert.equal(
    untouched.entries.some(({ slug }) => slug === "synthetic-fest"),
    false,
  );
  const visible = (await readCatalog({ database: db })).festivals.find(
    (festival) => festival.slug === value.festivalSlug,
  );
  assert.equal(visible?.updatedAt, value.fetchedAt);
  const queued = await db.catalogPlaylistRefresh.findUniqueOrThrow({
    where: { publicationId: publication.id },
  });
  assert.equal(queued.status, "PENDING");

  const repeated = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.equal(repeated?.id, publication.id);
  assert.equal(await db.catalogPublication.count({ where: { sourceId: publication.sourceId } }), 1);
  await assert.rejects(
    db.catalogPublication.update({
      where: { id: publication.id },
      data: { actorLabel: "tampered" },
    }),
    /append-only/,
  );
  await assert.rejects(
    db.catalogPublication.delete({ where: { id: publication.id } }),
    /append-only/,
  );
});

test("ingestion saves a compound billing as one addition without replacing existing artists", async () => {
  const compound = `Synthetic, Compound Act ${suffix}`;
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const before = await db.lineupEntry.findMany({ where: { editionId: edition.id } });
  const facts = result(compound);
  const attempt = await persist(facts);
  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: facts,
    sourceCommit: suffix,
  });
  assert.ok(publication);
  const after = await db.lineupEntry.findMany({
    where: { editionId: edition.id },
    include: { artist: true },
  });
  const inserted = after.find((row) => row.artist.name === compound);
  assert.ok(inserted);
  createdArtists.push(inserted.artist.slug);
  assert.equal(after.length, before.length + 1);
  assert.ok(before.every((row) => after.some((saved) => saved.id === row.id)));
  const snapshot = await readCatalog({ database: db });
  assert.ok(
    snapshot.festivals.find((item) => item.slug === "synthetic-fest")?.lineup.includes(compound),
  );
  assert.equal(
    (
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: facts,
        sourceCommit: suffix,
      })
    )?.id,
    publication.id,
  );
});

test("admin roster edits preserve retained and cancelled rows without reinstating cancelled identities", async () => {
  const cancelled = await db.lineupEntry.findFirstOrThrow({
    where: {
      edition: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
      billing: "LINEUP",
    },
    include: { artist: true },
  });
  await db.lineupEntry.update({ where: { id: cancelled.id }, data: { status: "CANCELLED" } });
  try {
    const facts = result(cancelled.artist.name);
    const attempt = await persist(facts);
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: facts, sourceCommit: suffix }),
      /Cancellation requires separate explicit review/,
    );
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
        .reviewState,
      "PENDING",
    );

    const edit = (afterValue: string[]) =>
      db.$transaction((tx) =>
        publishAdminFestivalChange(tx, {
          change: {
            id: randomUUID(),
            resourceKey: "synthetic-fest",
            field: "lineup",
            beforeValue: null,
            afterValue,
            sourceEvidence: null,
            parserRunId: null,
          },
          actorLabel: "test reviewer",
        }),
      );
    await assert.rejects(
      edit([cancelled.artist.name]),
      /Cancellation requires separate explicit review/,
    );
    // Build the edit from the same catalogue roster the Admin Console loads.
    const before = (await readCatalog({ database: db })).festivals.find(
      (item) => item.slug === "synthetic-fest",
    );
    assert.ok(before);
    assert.ok(!before.lineup.includes(cancelled.artist.name));
    const names = [
      `Synthetic Reviewed Replacement ${suffix}`,
      `Synthetic Reviewed Guest ${suffix}`,
    ];
    assert.ok(await edit([...before.lineup, ...names]));
    const activeBefore = await db.lineupEntry.findMany({
      where: { editionId: cancelled.editionId, billing: "LINEUP", status: "ANNOUNCED" },
      orderBy: { position: "asc" },
      include: { artist: true },
    });
    createdArtists.push(
      ...activeBefore
        .filter(({ artist }) => names.includes(artist.name))
        .map(({ artist }) => artist.slug),
    );
    const reversed = [...activeBefore].reverse();
    const reorder = await edit(reversed.map(({ artist }) => artist.name));
    assert.deepEqual(reorder?.affectedArtistIds, []);
    const activeAfter = await db.lineupEntry.findMany({
      where: { editionId: cancelled.editionId, billing: "LINEUP", status: "ANNOUNCED" },
      orderBy: { position: "asc" },
    });
    assert.deepEqual(
      activeAfter.map(({ id }) => id),
      reversed.map(({ id }) => id),
    );
    const remaining = reversed.filter(({ artist }) => artist.name !== names[0]);
    const removal = await edit(remaining.map(({ artist }) => artist.name));
    const removed = reversed.find(({ artist }) => artist.name === names[0]);
    assert.ok(removed);
    assert.deepEqual(removal?.affectedArtistIds, [removed.artistId]);
    const removedHistory = await readPublicAnnouncements(
      db,
      announcementFilters({ artist: removed.artist.slug }),
    );
    assert.equal(removedHistory.entries.filter(({ slug }) => slug === "synthetic-fest").length, 2);
    const unknown = await readPublicAnnouncements(
      db,
      announcementFilters({ artist: "unknown-fixture-artist" }),
    );
    assert.deepEqual(unknown.entries, []);
    const afterRemoval = await db.lineupEntry.findMany({
      where: { editionId: cancelled.editionId, billing: "LINEUP", status: "ANNOUNCED" },
      orderBy: { position: "asc" },
    });
    assert.deepEqual(
      afterRemoval.map(({ id }) => id),
      remaining.map(({ id }) => id),
    );
    const retained = await db.lineupEntry.findUniqueOrThrow({ where: { id: cancelled.id } });
    assert.equal(retained.status, "CANCELLED");
    assert.equal(retained.position, cancelled.position);
  } finally {
    await db.lineupEntry.update({ where: { id: cancelled.id }, data: { status: "ANNOUNCED" } });
  }
});

test("malformed reviewed roster arrays cannot remove published artists", async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const currentRoster = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id, billing: "HEADLINER" },
      orderBy: { position: "asc" },
      include: { artist: true },
    });
  const before = await currentRoster();
  assert.ok(before.length > 0);
  for (const invalid of [null, 7, "  "]) {
    const id = randomUUID();
    await assert.rejects(
      db.$transaction((tx) =>
        publishAdminFestivalChange(tx, {
          change: {
            id,
            resourceKey: "synthetic-fest",
            field: "headliners",
            beforeValue: before.map(({ artist }) => artist.name),
            afterValue: [`Reviewed invalid replacement ${suffix}`, invalid],
            sourceEvidence: null,
            parserRunId: null,
          },
          actorLabel: "test reviewer",
        }),
      ),
      /Invalid headliners list/,
    );
    assert.deepEqual(await currentRoster(), before);
    assert.equal(await db.catalogPublication.count({ where: { sourceId: `admin:${id}` } }), 0);
  }
});

test("fails closed and rolls back every catalog row when artist identity is ambiguous", async () => {
  const requestedName = `Ambiguous Artist ${suffix}`;
  const slug = encodeURIComponent(
    requestedName
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, ""),
  );
  await db.artist.create({
    data: {
      slug,
      name: `${requestedName} Other`,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  createdArtists.push(slug);
  const value = result(requestedName);
  const attempt = await persist(value);
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Artist slug collision/,
  );
  assert.equal(
    await db.catalogPublication.count({
      where: {
        sourceId: { startsWith: "ingestion:" },
        evidence: {
          path: ["candidateId"],
          equals: (
            await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } })
          ).id,
        },
      },
    }),
    0,
  );
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
  assert.equal(
    await db.lineupEntry.count({
      where: { edition: { festival: { slug: "synthetic-fest" } }, artist: { name: requestedName } },
    }),
    0,
  );
});

test("reuses the canonical artist when the observed name differs only by case", async () => {
  const canonicalName = `Case Artist ${suffix}`;
  const observedName = `Case artist ${suffix}`;
  const slug = encodeURIComponent(
    canonicalName
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, ""),
  );
  const canonical = await db.artist.create({
    data: {
      slug,
      name: canonicalName,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  createdArtists.push(slug);
  const value = result(observedName);
  const attempt = await persist(value);

  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });

  assert.ok(publication);
  assert.equal(await db.artist.count({ where: { slug } }), 1);
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
    select: { id: true },
  });
  const lineup = await db.lineupEntry.findUniqueOrThrow({
    where: { editionId_artistId: { editionId: edition.id, artistId: canonical.id } },
  });
  assert.equal(lineup.artistId, canonical.id);
});

test("rejects an edition mismatch before changing the catalog", async () => {
  const artist = `Wrong Edition ${suffix}`;
  const value = result(artist);
  value.candidate.observedEditionYears = [2028];
  const attempt = await persist(value);
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /does not match catalogue edition/,
  );
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
});

test("leased publication rejects an expired or reclaimed worker before catalog writes", async () => {
  const artist = `Lease Publication ${suffix}`;
  const value = result(artist);
  const attempt = await persist(value);
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  const festival = await db.festival.findUniqueOrThrow({ where: { slug: value.festivalSlug } });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festivalId: festival.id, recordState: "CURRENT" },
  });
  const ownerA = randomUUID();
  const ownerB = randomUUID();
  const source = await db.festivalSource.create({
    data: {
      festivalSlug: value.festivalSlug,
      festivalId: festival.id,
      editionId: edition.id,
      url: value.sourceUrl,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      editionYear: edition.year,
      configurationBackfilledAt: new Date(),
      leaseOwner: ownerA,
      leaseExpiresAt: new Date("2020-01-01T00:00:00.000Z"),
    },
  });
  const slug = encodeURIComponent(
    artist
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, ""),
  );
  createdArtists.push(slug);
  try {
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
        notificationEvents: [],
        sourceLease: { id: source.id, owner: ownerA, updatedAt: source.updatedAt },
      }),
      /lease is no longer active/,
    );
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: "ingestion:" + candidate.id } }),
      0,
    );
    assert.equal(await db.artist.count({ where: { slug } }), 0);
    const reassigned = await db.festivalSource.update({
      where: { id: source.id },
      data: {
        leaseOwner: ownerB,
        leaseExpiresAt: new Date(Date.now() + 300_000),
        updatedAt: new Date("2030-01-01T00:00:00.000Z"),
      },
    });
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
        notificationEvents: [],
        sourceLease: { id: source.id, owner: ownerA, updatedAt: source.updatedAt },
      }),
      /lease is no longer active/,
    );
    await db.festivalSource.update({
      where: { id: source.id },
      data: { enabled: false, updatedAt: new Date("2031-01-01T00:00:00.000Z") },
    });
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
        notificationEvents: [],
        sourceLease: { id: source.id, owner: ownerB, updatedAt: reassigned.updatedAt },
      }),
      /lease is no longer active/,
    );
    const restored = await db.festivalSource.update({
      where: { id: source.id },
      data: { enabled: true, updatedAt: new Date("2032-01-01T00:00:00.000Z") },
    });
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
        notificationEvents: [],
        sourceLease: { id: source.id, owner: ownerB, updatedAt: reassigned.updatedAt },
      }),
      /lease is no longer active/,
    );
    await db.festivalSource.update({
      where: { id: source.id },
      data: { leaseRecipeRevision: 1, leaseRecipeGeneration: 1, updatedAt: restored.updatedAt },
    });
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
        notificationEvents: [],
        sourceLease: { id: source.id, owner: ownerB, updatedAt: restored.updatedAt },
      }),
      /lease is no longer active/,
    );
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: "ingestion:" + candidate.id } }),
      0,
    );
    await db.festivalSource.update({
      where: { id: source.id },
      data: {
        leaseRecipeRevision: null,
        leaseRecipeGeneration: null,
        updatedAt: restored.updatedAt,
      },
    });
    const published = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
      notificationEvents: [],
      sourceLease: { id: source.id, owner: ownerB, updatedAt: restored.updatedAt },
    });
    assert.ok(published);
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: "ingestion:" + candidate.id } }),
      1,
    );
  } finally {
    await db.festivalSource.delete({ where: { id: source.id } });
  }
});

test("production Node exports playlist input from the committed database catalog", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "catalog-playlist-export-"));
  const output = path.join(directory, "catalog.json");
  const previous = await db.operationalState.findUnique({
    where: { key: TRACK_POLICY_MIGRATION_KEY },
  });
  try {
    await db.operationalState.deleteMany({ where: { key: TRACK_POLICY_MIGRATION_KEY } });
    await assert.rejects(
      execute(process.execPath, ["scripts/export-playlist-catalog.mjs", output], {
        env: process.env,
      }),
      /Artist track policy migration has not been verified/,
    );
    // Disposable test readiness only, never a production cutover or seed.
    await db.operationalState.create({
      data: { key: TRACK_POLICY_MIGRATION_KEY, payload: { schemaVersion: 1, ready: true } },
    });
    const execution = await execute(
      process.execPath,
      ["scripts/export-playlist-catalog.mjs", output],
      { env: process.env },
    );
    const exported = JSON.parse(await readFile(output, "utf8"));
    assert.equal(exported.season, 2027);
    assert.match(
      execution.stdout,
      new RegExp("Exported " + exported.festivals.length + " festivals for 2027"),
    );
    assert.ok(
      exported.festivals.some(
        ({ slug, artists }: { slug: string; artists: string[] }) =>
          slug === "synthetic-fest" && artists.includes("Sample Artist"),
      ),
    );
  } finally {
    await db.operationalState.deleteMany({ where: { key: TRACK_POLICY_MIGRATION_KEY } });
    if (previous)
      await db.operationalState.create({
        data: { ...previous, payload: previous.payload ?? Prisma.JsonNull },
      });
    await rm(directory, { recursive: true, force: true });
  }
});

// These cases only run under requireLocalDisposableDatabase above. No source
// configuration rows are created or converted by the fixture.
test(
  "guarded Rockharz sources UPDATE existing 2027 rows, queue ve" +
    "rified lineup changes and replay idempotently",
  async () => {
    const festival = await db.festival.findUniqueOrThrow({ where: { slug: "rockharz" } });
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festivalId: festival.id, year: 2027, recordState: "CURRENT" },
    });
    await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "TBA" } });
    const sources = [
      ["bands", "https://www.rockharz-festival.com/bands"],
      ["headliner", "https://www.rockharz-festival.com/headliner-alarm"],
      ["soldout", "https://www.rockharz-festival.com/das-rockharz-2027-ist-ausverkauft"],
    ];
    for (const [key, url] of sources) {
      const html = await readFile(
        new URL(`./fixtures/official-markup/rockharz-${key}-2027.html`, import.meta.url),
        "utf8",
      );
      const candidate = extractFestivalCandidate(
        html,
        parserSource("rockharz", { url }),
        new Date().toISOString(),
      );
      const value = evaluateCandidate(
        {
          ...catalogSeed.festivals[0],
          slug: "rockharz",
          editionYear: 2027,
          city: "Ballenstedt",
          startDate: "2027-07-07",
          endDate: "2027-07-10",
          status: "tba",
          lineup: [],
          headliners: [],
          ticketStatus: "unknown",
        },
        candidate,
      );
      assert.equal(value.publishable, true);
      const artistsBefore = new Set(
        (await db.artist.findMany({ select: { slug: true } })).map((a) => a.slug),
      );
      const attempt = await persist(value);
      const publication = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert.ok(publication);
      if (key === "headliner") {
        assert.deepEqual(publication.fields.sort(), ["headliners", "status"]);
        assert.equal(
          (await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).status,
          "PARTIAL",
        );
      }
      for (const a of await db.artist.findMany({ select: { slug: true } }))
        if (!artistsBefore.has(a.slug)) createdArtists.push(a.slug);
      assert.equal(publication.playlistRefreshRequested, key !== "soldout");
      assert.equal(
        await db.catalogPlaylistRefresh.count({ where: { publicationId: publication.id } }),
        key !== "soldout" ? 1 : 0,
      );
      const evidence = publication.evidence as {
        sourceUrl: string;
        evidenceIds: string[];
        playlistRefresh?: { status: string; policy: string; reason: string };
      };
      assert.equal(evidence.sourceUrl, url);
      assert.ok(evidence.evidenceIds.length);
      assert.equal(publication.lineupChanged, key !== "soldout");
      assert.equal(evidence.playlistRefresh, undefined);
      const stored = await db.ingestionCandidate.findUniqueOrThrow({
        where: { attemptId: attempt.id },
      });
      assert.equal(stored.reviewState, "PUBLISHED");
      assert.equal(stored.catalogueVersion, publication.id);
      const replay = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert.equal(replay?.id, publication.id);
      assert.equal(replay?.playlistRefreshRequested, key !== "soldout");
      assert.equal(
        await db.catalogPlaylistRefresh.count({ where: { publicationId: publication.id } }),
        key !== "soldout" ? 1 : 0,
      );
      assert.equal(
        await db.catalogPublication.count({ where: { sourceId: publication.sourceId } }),
        1,
      );
    }
    assert.equal(
      (await db.festival.findUniqueOrThrow({ where: { slug: "rockharz" } })).id,
      festival.id,
    );
    assert.equal(
      await db.festivalEdition.count({ where: { festivalId: festival.id, year: 2027 } }),
      1,
    );
    assert.equal(
      (await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).ticketStatus,
      "SOLD_OUT",
    );
    const lineup = await db.lineupEntry.findMany({
      where: { editionId: edition.id },
      include: { artist: true },
    });
    assert.equal(lineup.filter((e) => e.billing === "LINEUP").length, 29);
    assert.deepEqual(
      lineup.filter((e) => e.billing === "HEADLINER").map((e) => e.artist.name),
      ["AMON AMARTH"],
    );
    assert.equal(
      await db.catalogPlaylistRefresh.count({ where: { festivalSlug: "rockharz" } }),
      initialRockharzJobs + 2,
    );
  },
);

test("Rockharz status-only repair after 30 acts preserves artists/tickets and never queues on replay", async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "rockharz" }, year: 2027, recordState: "CURRENT" },
  });
  await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "TBA" } });
  const entries = await db.lineupEntry.findMany({
    where: { editionId: edition.id },
    include: { artist: true },
    orderBy: { id: "asc" },
  });
  assert.equal(entries.length, 30);
  assert.equal(edition.ticketStatus, "SOLD_OUT");
  const url = "https://www.rockharz-festival.com/headliner-alarm";
  const html = await readFile(
    new URL("./fixtures/official-markup/rockharz-headliner-2027.html", import.meta.url),
    "utf8",
  );
  const candidate = extractFestivalCandidate(
    html,
    parserSource("rockharz", { url }),
    new Date().toISOString(),
  );
  const current = {
    ...catalogSeed.festivals[0],
    slug: "rockharz",
    editionYear: 2027,
    status: "tba" as const,
    ticketStatus: "sold_out" as const,
    headliners: ["AMON AMARTH"],
    lineup: entries.filter((e) => e.billing === "LINEUP").map((e) => e.artist.name),
  };
  const value = evaluateCandidate(current, candidate);
  assert.equal(value.publishable, true);
  assert.deepEqual(
    value.changes.map((c) => c.field),
    ["status"],
  );
  const attempt = await persist(value);
  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.ok(publication);
  assert.deepEqual(publication.fields, ["status"]);
  assert.equal(publication.lineupChanged, false);
  assert.equal(publication.playlistRefreshRequested, false);
  const updated = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  assert.equal(updated.status, "PARTIAL");
  assert.equal(updated.ticketStatus, "SOLD_OUT");
  assert.deepEqual(
    await db.lineupEntry.findMany({
      where: { editionId: edition.id },
      include: { artist: true },
      orderBy: { id: "asc" },
    }),
    entries,
  );
  const stored = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(stored.reviewState, "PUBLISHED");
  assert.equal(stored.catalogueVersion, publication.id);
  const replay = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.equal(replay?.id, publication.id);
  assert.equal(replay?.playlistRefreshRequested, false);
  assert.equal(await db.catalogPublication.count({ where: { sourceId: publication.sourceId } }), 1);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { festivalSlug: "rockharz" } }),
    initialRockharzJobs + 2,
  );
  assert.deepEqual(evaluateCandidate({ ...current, status: "partial" }, candidate).changes, []);
});

test("Rockharz status-only repair rejects source, edition and status evidence drift atomically", async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "rockharz" }, year: 2027, recordState: "CURRENT" },
  });
  const url = "https://www.rockharz-festival.com/headliner-alarm";
  const html = await readFile(
    new URL("./fixtures/official-markup/rockharz-headliner-2027.html", import.meta.url),
    "utf8",
  );
  for (const drift of ["url", "edition", "candidate-evidence", "persisted-evidence"]) {
    await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "TBA" } });
    const candidate = extractFestivalCandidate(
      html,
      parserSource("rockharz", { url }),
      new Date().toISOString(),
    );
    const value = evaluateCandidate(
      {
        ...catalogSeed.festivals[0],
        slug: "rockharz",
        editionYear: 2027,
        status: "tba",
        headliners: ["AMON AMARTH"],
      },
      candidate,
    );
    if (drift === "url") {
      value.sourceUrl += "/";
      candidate.sourceUrl = value.sourceUrl;
      candidate.evidence.forEach((e) => (e.sourceUrl = value.sourceUrl));
    }
    if (drift === "edition") candidate.observedEditionYears = [];
    if (drift === "candidate-evidence")
      candidate.evidence = candidate.evidence.filter((e) => e.field !== "status");
    const persistedValue = structuredClone(value);
    if (drift === "persisted-evidence")
      persistedValue.candidate.evidence = persistedValue.candidate.evidence.filter(
        (e) => e.field !== "status",
      );
    const attempt = await persist(persistedValue);
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      /matching verified source evidence/,
    );
    assert.equal(
      (await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).status,
      "TBA",
    );
    const stored = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.equal(stored.reviewState, "PENDING");
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: "ingestion:" + stored.id } }),
      0,
    );
    assert.equal(
      await db.catalogPlaylistRefresh.count({ where: { festivalSlug: "rockharz" } }),
      initialRockharzJobs + 2,
    );
  }
});

test(
  "unreviewed Rockharz 2027 lineup source fails closed without " +
    "provider queue or partial catalogue write",
  async () => {
    const name = `Unsupported Source ` + suffix;
    const value = result(name, {
      festivalSlug: "rockharz",
      sourceUrl: "https://www.rockharz-festival.com/bands/",
    });
    value.candidate.festivalSlug = value.festivalSlug;
    value.candidate.sourceUrl = value.sourceUrl;
    value.candidate.evidence.forEach((e) => (e.sourceUrl = value.sourceUrl));
    value.candidate.status = "partial";
    value.candidate.evidence.push({
      field: "status",
      sourceUrl: value.sourceUrl,
      observedAt: value.fetchedAt,
      excerpt: "Synthetic wrong-source status",
    });
    value.changes.push({
      kind: "status_changed",
      field: "status",
      before: "tba",
      after: "partial",
      reviewRequired: false,
    });
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "rockharz" }, year: 2027, recordState: "CURRENT" },
    });
    await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "TBA" } });
    const attempt = await persist(value);
    const before = await db.artist.count();
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      /matching verified source evidence/,
    );
    assert.equal(await db.artist.count(), before);
    assert.equal(
      (await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).status,
      "TBA",
    );
    const stored = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: "ingestion:" + stored.id } }),
      0,
    );
    assert.equal(
      await db.catalogPlaylistRefresh.count({ where: { festivalSlug: "rockharz" } }),
      initialRockharzJobs + 2,
    );
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
        .reviewState,
      "PENDING",
    );
  },
);

test("Rockharz scoped publication collision rolls back partial rows and retains PENDING candidate", async () => {
  const first = `Scoped First ${suffix}`,
    collision = `Scoped Collision ${suffix}`;
  const slugFor = (name: string) =>
    encodeURIComponent(
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/gi, "-")
        .replace(/^-|-$/g, ""),
    );
  await db.artist.create({
    data: {
      slug: slugFor(collision),
      name: `${collision} Other`,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  createdArtists.push(slugFor(collision));
  const value = result(first, {
    festivalSlug: "rockharz",
    sourceUrl: "https://www.rockharz-festival.com/bands",
  });
  value.candidate.festivalSlug = value.festivalSlug;
  value.candidate.sourceUrl = value.sourceUrl;
  value.candidate.lineup = [first, collision];
  value.candidate.evidence.forEach((e) => (e.sourceUrl = value.sourceUrl));
  value.changes.push({
    kind: "artist_added",
    field: "lineup",
    after: collision,
    reviewRequired: false,
  });
  const attempt = await persist(value);
  const before = await db.lineupEntry.count({
    where: { edition: { festival: { slug: "rockharz" }, year: 2027 } },
  });
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Artist slug collision/,
  );
  assert.equal(await db.artist.count({ where: { slug: slugFor(first) } }), 0);
  assert.equal(
    await db.lineupEntry.count({
      where: { edition: { festival: { slug: "rockharz" }, year: 2027 } },
    }),
    before,
  );
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(
    await db.catalogPublication.count({ where: { sourceId: "ingestion:" + candidate.id } }),
    0,
  );
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { festivalSlug: "rockharz" } }),
    initialRockharzJobs + 2,
  );
});

function idaysResult(name: string): IngestionResult {
  const value = result(name, { festivalSlug: "idays", sourceUrl: "https://www.idays.it/" });
  value.changes = [
    { kind: "headliner_added", field: "headliners", after: name, reviewRequired: false },
  ];
  value.candidate = {
    ...value.candidate,
    festivalSlug: value.festivalSlug,
    sourceUrl: value.sourceUrl,
    artistListMode: "additive",
    headliners: [name],
    lineup: undefined,
    evidence: [
      {
        field: "headliners",
        sourceUrl: value.sourceUrl,
        observedAt: value.fetchedAt,
        excerpt: name,
      },
    ],
  };
  return value;
}

test("verified I-Days additions publish atomically without provider jobs, including replay", async () => {
  const headliner = `Synthetic Idays Headliner ${suffix}`;
  const value = idaysResult(headliner);
  const attempt = await persist(value);
  const before = await db.catalogPlaylistRefresh.count();
  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.ok(publication);
  assert.equal(publication.playlistRefreshRequested, false);
  const stored = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(stored.reviewState, "PUBLISHED");
  assert.equal(stored.catalogueVersion, publication.id);
  const { readSocialPreview } = await import("../lib/catalog/social-preview.ts");
  assert.deepEqual((await readSocialPreview("festivals", "idays", "en", 2027))?.headliners, [
    headliner,
  ]);
  assert.ok(
    await db.lineupEntry.findFirst({
      where: {
        edition: { festival: { slug: "idays" } },
        artist: { name: value.changes[0].after! },
        billing: "HEADLINER",
      },
    }),
  );
  assert.equal(
    (publication.evidence as { playlistRefresh: { policy: string } }).playlistRefresh.policy,
    "explicit-refresh-only",
  );
  assert.equal(
    (
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      })
    )?.playlistRefreshRequested,
    false,
  );
  assert.equal(await db.catalogPlaylistRefresh.count(), before);
});

test("I-Days provenance drift and identity collisions roll back without catalog or provider writes", async () => {
  for (const drift of [
    "host",
    "edition",
    "mode",
    "evidence",
    "persisted-evidence",
    "requested-url",
    "billing",
    "identity",
  ]) {
    const name = `Synthetic Idays Drift ${drift} ${suffix}`;
    const value = idaysResult(name);
    if (drift === "host") {
      value.sourceUrl = "https://evil.test/";
      value.candidate.sourceUrl = value.sourceUrl;
      value.candidate.evidence.forEach((e) => (e.sourceUrl = value.sourceUrl));
    }
    if (drift === "edition") value.candidate.observedEditionYears = [];
    if (drift === "mode") value.candidate.artistListMode = undefined;
    if (drift === "evidence") value.candidate.evidence = [];
    if (drift === "billing") {
      const edition = await db.festivalEdition.findFirstOrThrow({
        where: { festival: { slug: "idays" }, recordState: "CURRENT" },
      });
      const artist = await db.artist.create({
        data: {
          slug: name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, ""),
          name,
          identityState: "UNRESOLVED",
          aliases: [],
          genres: [],
          topTracks: [],
          recentSetlists: [],
          freshness: {},
        },
      });
      await db.lineupEntry.create({
        data: { editionId: edition.id, artistId: artist.id, billing: "LINEUP", position: 0 },
      });
    }
    if (drift === "identity")
      await db.artist.create({
        data: {
          slug: name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-|-$/g, ""),
          name: name + " Other",
          identityState: "UNRESOLVED",
          aliases: [],
          genres: [],
          topTracks: [],
          recentSetlists: [],
          freshness: {},
        },
      });
    const persisted = structuredClone(value);
    if (drift === "persisted-evidence") persisted.candidate.evidence = [];
    if (drift === "requested-url") persisted.sourceUrl = "https://www.idays.it/line-up";
    const attempt = await persist(persisted);
    const before = {
      artists: await db.artist.count(),
      entries: await db.lineupEntry.count(),
      jobs: await db.catalogPlaylistRefresh.count(),
      publications: await db.catalogPublication.count(),
    };
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      drift === "edition"
        ? /Cannot publish a lineup without one verified edition year/
        : /I-Days publication requires|Ambiguous billing|Artist slug collision|publication scope does not match/,
    );
    assert.deepEqual(
      {
        artists: await db.artist.count(),
        entries: await db.lineupEntry.count(),
        jobs: await db.catalogPlaylistRefresh.count(),
        publications: await db.catalogPublication.count(),
      },
      before,
    );
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
        .reviewState,
      "PENDING",
    );
  }
});

function graspopResult(name: string): IngestionResult {
  const value = result(name, {
    festivalSlug: "graspop",
    sourceUrl: "https://www.graspop.be/en/info/festival-essentials",
  });
  value.changes = [
    { kind: "headliner_added", field: "headliners", after: name, reviewRequired: false },
    {
      kind: "status_changed",
      field: "status",
      before: "tba",
      after: "partial",
      reviewRequired: false,
    },
  ];
  value.candidate = {
    ...value.candidate,
    festivalSlug: "graspop",
    sourceUrl: value.sourceUrl,
    startDate: "2027-06-17",
    endDate: "2027-06-20",
    status: "partial",
    headliners: [name],
    lineup: undefined,
    artistListMode: "additive",
    lineupScope: "announcement",
    evidence: ["startDate", "endDate", "headliners", "status"].map((field) => ({
      field: field as "startDate" | "endDate" | "headliners" | "status",
      sourceUrl: value.sourceUrl,
      observedAt: value.fetchedAt,
      excerpt: "Synthetic independently corroborated announcement",
    })),
  };
  return value;
}
test(
  "verified Graspop additions publish catalogue/status/complete" +
    "ness atomically, never provider jobs, including replay",
  async () => {
    const value = graspopResult(`Synthetic Graspop Head ${suffix}`);
    const attempt = await persist(value);
    const jobs = await db.catalogPlaylistRefresh.count();
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(publication);
    assert.equal(publication.playlistRefreshRequested, false);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "graspop" }, recordState: "CURRENT" },
      include: { lineup: true },
    });
    assert.equal(edition.status, "PARTIAL");
    assert.equal(edition.completeness, "PARTIAL");
    assert.equal(edition.lineup.length, 1);
    assert.equal((publication.evidence as any).playlistRefresh.policy, "explicit-refresh-only");
    const replay = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.equal(replay?.id, publication.id);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  },
);
test(
  "Graspop provenance, edition, mode, persisted-value, requeste" +
    "d-source and removal drift roll back without provider effect" +
    "s",
  async () => {
    for (const drift of [
      "host",
      "edition",
      "mode",
      "evidence",
      "persisted-value",
      "persisted-mode",
      "requested-source",
      "removal",
    ]) {
      const value = graspopResult(`Synthetic Graspop ${drift} ${suffix}`);
      if (drift === "host") {
        value.sourceUrl = "https://evil.test/";
        value.candidate.sourceUrl = value.sourceUrl;
        value.candidate.evidence.forEach((e) => (e.sourceUrl = value.sourceUrl));
      }
      if (drift === "edition") value.candidate.observedEditionYears = [2026];
      if (drift === "mode") value.candidate.artistListMode = undefined;
      if (drift === "evidence") value.candidate.evidence = [];
      if (drift === "removal") value.changes[0].kind = "headliner_removed";
      const stored = structuredClone(value);
      if (drift === "persisted-value") stored.candidate.headliners = ["Different synthetic name"];
      if (drift === "persisted-mode") stored.candidate.lineupScope = undefined;
      if (drift === "requested-source") stored.sourceUrl = "https://www.graspop.be/en/";
      const attempt = await persist(stored);
      const counts = async () => ({
        artists: await db.artist.count(),
        entries: await db.lineupEntry.count(),
        jobs: await db.catalogPlaylistRefresh.count(),
        publications: await db.catalogPublication.count(),
      });
      const before = await counts();
      await assert.rejects(
        publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
        drift === "removal"
          ? /Invalid automatic lineup addition/
          : drift === "persisted-value"
            ? /Lineup addition is missing from the observed billing/
            : new RegExp(
                "Graspop publication requires|Candidate edition 2026 does not match catalogue edition 2027|" +
                  "publication scope does not match",
              ),
      );
      assert.deepEqual(await counts(), before);
      assert.equal(
        (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
          .reviewState,
        "PENDING",
      );
    }
  },
);

test("RFP official additions publish once, retain Neck Deep and queue normal playlist work", async () => {
  const current = JSON.parse(
    await readFile(
      new URL("./fixtures/official-markup/rfp-reviewed-20261103.json", import.meta.url),
      "utf8",
    ),
  );
  const html = await readFile(
    new URL("./fixtures/official-markup/rfp-current-20261103.html", import.meta.url),
    "utf8",
  );
  const candidate = extractFestivalCandidate(
    html,
    parserSource("rock-for-people", { url: "https://rockforpeople.cz/" }),
    new Date().toISOString(),
  );
  const value = evaluateCandidate(current, candidate);
  assert.equal(value.publishable, true);
  assert.equal(value.changes.length, 46);
  const attempt = await persist(value);
  const publication = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.ok(publication?.playlistRefreshRequested);
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: current.slug }, recordState: "CURRENT" },
    include: { lineup: { include: { artist: true } } },
  });
  assert.equal(edition.lineup.length, 63);
  assert.ok(edition.lineup.some((x) => x.artist.name === "Neck Deep"));
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: publication.id } }),
    1,
  );
  const again = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.equal(again?.id, publication.id);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { publicationId: publication.id } }),
    1,
  );
  const full = {
    ...current,
    headliners: edition.lineup.filter((x) => x.billing === "HEADLINER").map((x) => x.artist.name),
    lineup: edition.lineup.filter((x) => x.billing !== "HEADLINER").map((x) => x.artist.name),
  };
  assert.deepEqual(evaluateCandidate(full, candidate).changes, []);
});

test(
  "real Graspop full bill crosses persisted publication fences " +
    "once, preserving provider deferral and old artists",
  async () => {
    const bundle = JSON.parse(
      await readFile(
        new URL("./fixtures/graspop-current/full-announcement.json", import.meta.url),
        "utf8",
      ),
    );
    const candidate = extractFestivalCandidate(
      JSON.stringify(bundle),
      parserSource("graspop", { url: "https://www.graspop.be/en/info/festival-essentials" }),
      new Date().toISOString(),
    );
    const value = evaluateCandidate(
      {
        slug: "graspop",
        editionYear: 2027,
        name: "Synthetic Graspop",
        startDate: "2027-06-17",
        endDate: "2027-06-20",
        status: "partial",
        ticketStatus: "unknown",
        headliners: [],
        lineup: [],
      } as any,
      candidate,
    );
    assert.equal(value.publishable, true);
    assert.equal(candidate.lineup?.length, 102);
    const old = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "graspop" }, recordState: "CURRENT" },
      include: { lineup: true },
    });
    const jobs = await db.catalogPlaylistRefresh.count();
    const artists = new Set(
      (await db.artist.findMany({ select: { slug: true } })).map((a) => a.slug),
    );
    const attempt = await persist(value);
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(publication);
    for (const a of await db.artist.findMany({ select: { slug: true } }))
      if (!artists.has(a.slug)) createdArtists.push(a.slug);
    const saved = await db.festivalEdition.findUniqueOrThrow({
      where: { id: old.id },
      include: { lineup: { include: { artist: true } } },
    });
    assert.equal(saved.lineup.length, old.lineup.length + 110);
    assert.ok(
      old.lineup.every((a) => saved.lineup.some((b) => b.id === a.id && b.billing === a.billing)),
    );
    assert.equal(
      saved.lineup.filter(
        (a) =>
          candidate.lineup?.some((n) => n.toLowerCase() === a.artist.name.toLowerCase()) &&
          a.billing === "LINEUP",
      ).length,
      102,
    );
    assert.equal(publication.playlistRefreshRequested, false);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      publication.id,
    );
    const broken = structuredClone(value);
    broken.candidate.evidence = broken.candidate.evidence.filter((e) => e.field !== "lineup");
    const invalid = await persist(broken);
    const counts = () =>
      Promise.all([
        db.artist.count(),
        db.lineupEntry.count(),
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
      ]);
    const before = await counts();
    await assert.rejects(
      publishIngestionResult(db, { attemptId: invalid.id, result: broken, sourceCommit: suffix }),
      /Graspop publication requires/,
    );
    assert.deepEqual(await counts(), before);
  },
);

test(
  "Download full official bill publishes 100 acts and partial c" +
    "ompleteness without provider jobs, replay is idempotent",
  async () => {
    const bundle = JSON.parse(
      await readFile(new URL("./fixtures/download-announcement.json", import.meta.url), "utf8"),
    );
    const candidate = extractFestivalCandidate(
      JSON.stringify(bundle),
      parserSource("download", { url: "https://downloadfestival.co.uk/" }),
      new Date().toISOString(),
    );
    const value = evaluateCandidate(
      {
        slug: "download",
        editionYear: 2027,
        startDate: "2027-06-09",
        endDate: "2027-06-13",
        headliners: [],
        lineup: [],
        status: "tba",
        ticketStatus: "unknown",
      } as any,
      candidate,
    );
    assert.equal(value.publishable, true);
    const attempt = await persist(value);
    const jobs = await db.catalogPlaylistRefresh.count();
    const pub = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(pub);
    assert.equal(pub.playlistRefreshRequested, false);
    const ed = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "download" }, recordState: "CURRENT" },
      include: { lineup: true },
    });
    assert.equal(ed.lineup.length, 100);
    assert.equal(ed.lineup.filter((l) => l.billing === "HEADLINER").length, 3);
    assert.equal(ed.status, "PARTIAL");
    assert.equal(ed.completeness, "PARTIAL");
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      pub.id,
    );
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  },
);

test("Download status-only announcement repairs TBA completeness with an already stored roster", async () => {
  const bundle = JSON.parse(
    await readFile(new URL("./fixtures/download-announcement.json", import.meta.url), "utf8"),
  );
  const candidate = extractFestivalCandidate(
    JSON.stringify(bundle),
    parserSource("download", { url: "https://downloadfestival.co.uk/" }),
    new Date().toISOString(),
  );
  const ed = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "download" }, recordState: "CURRENT" },
  });
  await db.festivalEdition.update({
    where: { id: ed.id },
    data: { status: "TBA", completeness: "TBA" },
  });
  const value = evaluateCandidate(
    {
      slug: "download",
      editionYear: 2027,
      startDate: "2027-06-09",
      endDate: "2027-06-13",
      headliners: candidate.headliners!,
      lineup: candidate.lineup!,
      status: "tba",
      ticketStatus: "unknown",
    } as any,
    candidate,
  );
  assert.equal(value.publishable, true);
  assert.deepEqual(
    value.changes.map((c) => c.field),
    ["status"],
  );
  const attempt = await persist(value);
  const jobs = await db.catalogPlaylistRefresh.count();
  const pub = await publishIngestionResult(db, {
    attemptId: attempt.id,
    result: value,
    sourceCommit: suffix,
  });
  assert.ok(pub);
  const after = await db.festivalEdition.findUniqueOrThrow({
    where: { id: ed.id },
    include: { lineup: true },
  });
  assert.equal(after.status, "PARTIAL");
  assert.equal(after.completeness, "PARTIAL");
  assert.equal(after.lineup.length, 100);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  assert.equal(
    (
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      })
    )?.id,
    pub.id,
  );
});

test(
  "Download completeness-only repair flows through DB catalog, " +
    "policy, persisted diffs and publication",
  async () => {
    const bundle = JSON.parse(
      await readFile(new URL("./fixtures/download-announcement.json", import.meta.url), "utf8"),
    );
    const candidate = extractFestivalCandidate(
      JSON.stringify(bundle),
      parserSource("download", { url: "https://downloadfestival.co.uk/" }),
      new Date().toISOString(),
    );
    const ed = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "download" }, recordState: "CURRENT" },
    });
    await db.festivalEdition.update({
      where: { id: ed.id },
      data: { status: "PARTIAL", completeness: "TBA" },
    });
    const current = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "download",
    )!;
    assert.equal(current.completeness, "tba");
    const value = evaluateCandidate(current, candidate);
    assert.equal(value.publishable, true);
    assert.deepEqual(
      value.changes.map((c) => c.field),
      ["completeness"],
    );
    const jobs = await db.catalogPlaylistRefresh.count();
    const attempt = await persist(value);
    const pub = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(pub);
    assert.deepEqual(pub.fields, ["completeness"]);
    assert.equal(pub.playlistRefreshRequested, false);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      pub.id,
    );
    const after = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "download",
    )!;
    assert.equal(after.completeness, "partial");
    assert.equal(after.status, "partial");
    assert.equal(after.headliners.length + after.lineup.length, 100);
    assert.deepEqual(evaluateCandidate(after, candidate).changes, []);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  },
);
test("unverified Download addition cannot acquire provider deferral or publish catalogue rows", async () => {
  const bundle = JSON.parse(
    await readFile(new URL("./fixtures/download-announcement.json", import.meta.url), "utf8"),
  );
  const candidate = extractFestivalCandidate(
    JSON.stringify(bundle),
    parserSource("download", { url: "https://downloadfestival.co.uk/" }),
    new Date().toISOString(),
  );
  candidate.sourceUrl = "https://untrusted.example/";
  candidate.lineup!.push(`Unverified Download ${suffix}`);
  const current = (await readCatalog({ database: db })).festivals.find(
    (f) => f.slug === "download",
  )!;
  const value = evaluateCandidate(current, candidate);
  assert.equal(value.publishable, false);
  // Exercise publication's independent guard even if an upstream caller bypasses policy.
  value.publishable = true;
  value.reviewReasons = [];
  const attempt = await persist(value);
  const counts = () =>
    Promise.all([
      db.artist.count(),
      db.lineupEntry.count(),
      db.catalogPublication.count(),
      db.catalogPlaylistRefresh.count(),
    ]);
  const before = await counts();
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Download publication requires verified official announcement evidence/,
  );
  assert.deepEqual(await counts(), before);
});

test("Rock am Ring formatting variants reuse canonical IDs without renaming artists", async () => {
  for (const [canonicalName, observedName] of [
    [`HANABIE ${suffix}.`, `Hanabie ${suffix}`],
    [`Maple's Pet Dinosaur ${suffix}`, `Maple’s Pet Dinosaur ${suffix}`],
  ]) {
    const slug = canonicalName
      .toLowerCase()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-|-$/g, "");
    const canonical = await db.artist.create({
      data: {
        slug,
        name: canonicalName,
        aliases: [],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    createdArtists.push(slug);
    const value = result(observedName),
      attempt = await persist(value);
    assert.ok(
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      }),
    );
    assert.equal(
      (await db.artist.findUniqueOrThrow({ where: { id: canonical.id } })).name,
      canonicalName,
    );
    assert.equal(await db.artist.count({ where: { slug } }), 1);
    assert.equal(
      await db.lineupEntry.count({
        where: { artistId: canonical.id, edition: { festival: { slug: "synthetic-fest" } } },
      }),
      1,
    );
  }
});

test("formatting-equivalent duplicate identities stay blocked and roll back", async () => {
  const stem = `Formatting Duplicate ${suffix}`;
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "");
  for (const [name, identitySlug] of [
    [stem, slug],
    [stem + ".", slug + "-other"],
  ]) {
    await db.artist.create({
      data: {
        slug: identitySlug,
        name,
        aliases: [],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    createdArtists.push(identitySlug);
  }
  const value = result(stem),
    attempt = await persist(value);
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Ambiguous artist identity/,
  );
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
});

test("mixed-apostrophe duplicate identity is rejected before any catalog write", async () => {
  const stem = `Rock 'n' Roll ${suffix}`;
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/gi, "-")
    .replace(/^-|-$/g, "");
  for (const [name, identitySlug] of [
    [stem, slug],
    [`Rock ‘n’ Roll ${suffix}`, slug + "-other"],
  ]) {
    await db.artist.create({
      data: {
        slug: identitySlug,
        name,
        aliases: [],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    createdArtists.push(identitySlug);
  }
  const value = result(stem),
    attempt = await persist(value);
  const counts = () =>
    Promise.all([
      db.lineupEntry.count(),
      db.catalogPublication.count(),
      db.catalogPlaylistRefresh.count(),
    ]);
  const before = await counts();
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Ambiguous artist identity/,
  );
  assert.deepEqual(await counts(), before);
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
});

test(
  "Provinssi shell imports official dates and 19 unranked acts " +
    "without provider jobs; replay is idempotent",
  async () => {
    // Local disposable DB only; make repeated suite runs independent.
    await db.festival.deleteMany({ where: { slug: "provinssi" } });
    const f = await db.festival.create({
      data: {
        slug: "provinssi",
        name: "Synthetic Provinssi",
        country: "Finland",
        countryCode: "FI",
        officialUrl: "https://www.provinssi.fi/en/",
        genres: [],
      },
    });
    const shell = await db.festivalEdition.create({
      data: {
        festivalId: f.id,
        year: 2027,
        status: "TBA",
        ticketStatus: "UNKNOWN",
        recordState: "CURRENT",
        completeness: "TBA",
        sourceUpdatedAt: new Date(),
      },
    });
    const html = await readFile(
      new URL("./fixtures/official-markup/provinssi-excerpt.html", import.meta.url),
      "utf8",
    );
    const c = extractFestivalCandidate(
      html,
      parserSource("provinssi", { url: "https://www.provinssi.fi/en/" }),
      new Date().toISOString(),
    );
    const current = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "provinssi",
    )!;
    const value = evaluateCandidate(current, c);
    assert.equal(value.publishable, true);
    assert.deepEqual(value.reviewReasons, []);
    const attempt = await persist(value),
      jobs = await db.catalogPlaylistRefresh.count();
    const pub = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(pub);
    assert.equal(pub.playlistRefreshRequested, false);
    const ed = await db.festivalEdition.findUniqueOrThrow({
      where: { id: shell.id },
      include: { lineup: true },
    });
    assert.equal(ed.startDate?.toISOString().slice(0, 10), "2027-07-01");
    assert.equal(ed.endDate?.toISOString().slice(0, 10), "2027-07-03");
    assert.equal(ed.lineup.length, 19);
    assert.ok(ed.lineup.every((l) => l.billing === "LINEUP"));
    assert.equal(ed.status, "PARTIAL");
    assert.equal(ed.completeness, "PARTIAL");
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      pub.id,
    );
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    const after = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "provinssi",
    )!;
    assert.deepEqual(evaluateCandidate(after, c).changes, []);
  },
);

test("Provinssi provenance drift rolls back catalogue, completeness and provider writes", async () => {
  const html = await readFile(
    new URL("./fixtures/official-markup/provinssi-excerpt.html", import.meta.url),
    "utf8",
  );
  for (const drift of [
    "url",
    "edition",
    "mode",
    "evidence",
    "persisted-mode",
    "persisted-value",
    "requested-url",
    "removal",
  ]) {
    const c = extractFestivalCandidate(
      html,
      parserSource("provinssi", { url: "https://www.provinssi.fi/en/" }),
      new Date().toISOString(),
    );
    c.lineup!.push(`Synthetic Provinssi ${drift} ${suffix}`);
    const current = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "provinssi",
    )!;
    const value = evaluateCandidate(current, c);
    if (drift === "url") {
      value.sourceUrl = c.sourceUrl = "https://untrusted.example/";
      c.evidence.forEach((e) => (e.sourceUrl = c.sourceUrl));
    }
    if (drift === "edition") c.observedEditionYears = [2026];
    if (drift === "mode") delete c.artistListMode;
    if (drift === "evidence") c.evidence = [];
    if (drift === "removal") value.changes[0].kind = "artist_removed";
    const attempt = await persist(value);
    if (drift === "persisted-mode" || drift === "persisted-value") {
      const normalized = JSON.parse(JSON.stringify(c));
      if (drift === "persisted-mode") delete normalized.artistListMode;
      else normalized.lineup = ["Unverified artist"];
      await db.ingestionCandidate.update({
        where: { attemptId: attempt.id },
        data: { normalized },
      });
    }
    if (drift === "requested-url")
      await db.ingestionAttempt.update({
        where: { id: attempt.id },
        data: { requestedUrl: "https://untrusted.example/" },
      });
    const counts = () =>
      Promise.all([
        db.lineupEntry.count(),
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
        db.festivalEdition.findMany({ where: { festival: { slug: "provinssi" } } }),
      ]);
    const before = await counts();
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      drift === "removal"
        ? /Invalid automatic lineup addition/
        : drift === "persisted-value"
          ? /Lineup addition is missing from the observed billing/
          : /Provinssi publication requires|Candidate edition 2026|publication scope does not match/,
    );
    assert.deepEqual(await counts(), before);
  }
});

test("a scoped refresh approval rejects invalid calendar dates and reversed ranges", async () => {
  const rollback = new Error("rollback scoped date fixture");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
      });
      const run = await tx.adminParserRun.create({
        data: {
          festivalSlug: "synthetic-fest",
          sourceId: "https://festival.example.test/",
          adapter: "fixture",
          status: "SUCCEEDED",
          startedAt: new Date("2026-01-01T10:00:00Z"),
          finishedAt: new Date("2026-01-01T10:01:00Z"),
          log: [],
        },
      });
      const change = {
        id: randomUUID(),
        resourceKey: "synthetic-fest",
        field: "startDate",
        beforeValue: edition.startDate!.toISOString().slice(0, 10),
        afterValue: "2027-06-13",
        sourceEvidence: {
          kind: "scoped-refresh",
          editionId: edition.id,
          editionYear: edition.year,
        },
        parserRunId: run.id,
      };
      const approve = (afterValue: string) =>
        publishAdminFestivalChange(tx, {
          change: { ...change, afterValue },
          actorLabel: "synthetic-date-review",
        });
      await assert.rejects(approve("2027-06-31"), /Festival dates must be valid calendar dates/);
      await assert.rejects(
        approve(change.afterValue),
        /Festival end date cannot precede the start date/,
      );
      assert.equal(
        await tx.catalogPublication.count({ where: { sourceId: `admin:${change.id}` } }),
        0,
      );
      assert.deepEqual(
        await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } }),
        edition,
      );

      // A one-day interval remains valid.
      await approve("2027-06-12");
      const current = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.equal(current.startDate?.toISOString().slice(0, 10), "2027-06-12");
      assert.equal(current.endDate?.toISOString().slice(0, 10), "2027-06-12");
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("free admission survives ingestion/replay and stale rollback without ticket offers", async () => {
  const { ticketPresentation, hasAvailableTickets } = await import("../lib/tickets.ts");
  const { festivalMusicEvent } = await import("../lib/seo.ts");
  const { notificationEventsForChanges } = await import("../lib/ingestion/notification-events.ts");
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const current = async () =>
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === "synthetic-fest")!;
  const make = async () => {
    const c = result("unused").candidate;
    delete c.lineup;
    c.ticketStatus = "free";
    c.evidence = [
      {
        field: "ticketStatus",
        sourceUrl: c.sourceUrl,
        observedAt: c.fetchedAt,
        excerpt: "Synthetic current-edition statement: free unticketed general admission",
      },
    ];
    return evaluateCandidate(await current(), c);
  };
  try {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "UNKNOWN", ticketsUrl: "https://festival.example.test/camping" },
    });
    const value = await make();
    assert.equal(value.publishable, true);
    const attempt = await persist(value);
    const jobs = await db.catalogPlaylistRefresh.count();
    const pub = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(pub);
    assert.equal(pub.playlistRefreshRequested, false);
    const item = await current();
    assert.equal(item.ticketStatus, "free");
    assert.equal(ticketPresentation(item).href, item.officialUrl);
    assert.equal(hasAvailableTickets(item), false);
    const event = festivalMusicEvent(item);
    assert.ok(event);
    assert.equal(event.isAccessibleForFree, true);
    assert.equal("offers" in event, false);
    assert.deepEqual(notificationEventsForChanges(item, value.changes, value.fetchedAt), []);
    const stored = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.equal((stored.normalized as any).ticketStatus, "free");
    assert.equal(stored.reviewState, "PUBLISHED");
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      pub.id,
    );
    assert.deepEqual((await make()).changes, []);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "UNKNOWN" },
    });
    const stale = await make();
    const staleAttempt = await persist(stale);
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "SOLD_OUT" },
    });
    const publications = await db.catalogPublication.count();
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: staleAttempt.id,
        result: stale,
        sourceCommit: suffix,
      }),
      /Stale ticketStatus/,
    );
    assert.equal((await current()).ticketStatus, "sold_out");
    assert.equal(await db.catalogPublication.count(), publications);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  } finally {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: {
        ticketStatus: edition.ticketStatus,
        ticketsUrl: edition.ticketsUrl,
        sourceUpdatedAt: edition.sourceUpdatedAt,
      },
    });
  }
});

test("explicit ticket states survive reviewed publication and canonical public readback", async () => {
  const { ticketPresentation } = await import("../lib/tickets.ts");
  const { festivalMusicEvent } = await import("../lib/seo.ts");
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  let previous = edition.ticketStatus.toLowerCase();
  try {
    for (const status of [
      "not_on_sale",
      "available",
      "low",
      "sold_out",
      "sales_ended",
      "free",
      "unavailable",
      "unknown",
    ] as const) {
      const publication = await db.$transaction((tx) =>
        publishAdminFestivalChange(tx, {
          actorLabel: "synthetic-ticket-review",
          change: {
            id: `ticket-${suffix}-${status}`,
            resourceKey: "synthetic-fest",
            field: "ticketStatus",
            beforeValue: previous,
            afterValue: status,
            sourceEvidence: {
              url: "https://festival.example.test/tickets",
              note: `Synthetic reviewed ${status} fixture`,
            },
            parserRunId: null,
          },
        }),
      );
      assert.ok(publication);
      assert.equal(publication.playlistRefreshRequested, false);
      const { festivals } = await readCatalog({ database: db });
      const item = festivals.find((item) => item.slug === "synthetic-fest")!;
      assert.equal(item.ticketStatus, status);
      const linked = { ...item, ticketsUrl: "https://festival.example.test/tickets" };
      assert.equal(ticketPresentation(linked).status, status);
      const event = festivalMusicEvent(linked);
      assert.ok(event);
      assert.equal("offers" in event, false);
      const stored = await db.catalogPublication.findUniqueOrThrow({
        where: { id: publication.id },
      });
      assert.deepEqual(stored.fields, ["ticketStatus"]);
      assert.equal((stored.evidence as any).sourceEvidence.url, linked.ticketsUrl);
      previous = status;
    }
  } finally {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: edition.ticketStatus, sourceUpdatedAt: edition.sourceUpdatedAt },
    });
  }
});

for (const slug of ["wacken-open-air", "download", "rock-am-ring", "rock-im-park", "motocultor"]) {
  test(`${slug}: fetch → producer → durable ticket evidence → canonical readback and replay`, async () => {
    const { fetchSource } = await import("../lib/ingestion/fetch.ts");
    const { TICKET_SUPPLEMENT, ticketSupplementUrl } =
      await import("../lib/ingestion/ticket-supplements.ts");
    const source = parserSource(slug, {
      url: {
        download: "https://downloadfestival.co.uk/",
        motocultor: "https://www.motocultor-festival.com/",
        "wacken-open-air": "https://www.wacken.com/",
        "rock-am-ring": "https://www.rock-am-ring.com/",
        "rock-im-park": "https://www.rock-im-park.com/",
      }[slug]!,
      strategies: ["html_fallback"],
    });
    const ticketUrl = ticketSupplementUrl(source)!;
    const fixtureBySlug: Record<string, string> = {
      download: "download-regular-admission",
      motocultor: "motocultor-regular-pass",
      "wacken-open-air": "wacken-standard-pass",
    };
    const fixtureName = fixtureBySlug[slug] ?? `${slug}-regular-admission`;
    const fixture = await readFile(
      new URL(`./fixtures/ticket-status/${fixtureName}.html`, import.meta.url),
      "utf8",
    );
    const festival = await db.festival.upsert({
      where: { slug },
      create: {
        slug,
        name: `Synthetic ${slug}`,
        country: "Testland",
        countryCode: "DE",
        officialUrl: source.url,
        genres: [],
      },
      update: {},
    });
    const edition = await db.festivalEdition.upsert({
      where: { festivalId_year: { festivalId: festival.id, year: 2027 } },
      create: {
        festivalId: festival.id,
        year: 2027,
        status: "PARTIAL",
        ticketStatus: "UNKNOWN",
        recordState: "CURRENT",
        completeness: "PARTIAL",
        sourceUpdatedAt: new Date("2026-01-01"),
      },
      update: { ticketStatus: "UNKNOWN", ticketsUrl: null },
    });
    const current = () =>
      readCatalog({ database: db }).then((c) => c.festivals.find((f) => f.slug === slug)!);
    const jobs = await db.catalogPlaylistRefresh.count();
    const providerJobs = await db.festivalPlaylist.count();
    // Frozen, minimal official structural fixtures only: no live provider calls.
    const requested: string[] = [];
    const fetched = await fetchSource(source, {
      maxAttempts: 1,
      fetchImpl: async (target) => {
        requested.push(String(target));
        return new Response(
          String(target) === ticketUrl ? fixture : `<a href="${ticketUrl}">Tickets</a>`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    assert.ok(requested.includes(ticketUrl));
    const candidate = extractFestivalCandidate(
      await fetched.response.text(),
      source,
      new Date().toISOString(),
    );
    const value = evaluateCandidate(await current(), candidate);
    assert.equal(value.publishable, true, JSON.stringify(value.reviewReasons));
    assert.equal(candidate.ticketStatus, "available"); // sold-out side products must not win
    const attempt = await persist(value);
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.ok(publication);
    assert.equal(publication.playlistRefreshRequested, false);
    const item = await current();
    assert.equal(item.ticketStatus, "available");
    assert.equal(item.ticketsUrl, ticketUrl);
    const evidence = await db.ingestionEvidence.findMany({
      where: {
        candidate: { attemptId: attempt.id },
        field: { in: ["ticketStatus", "ticketsUrl"] },
      },
    });
    assert.equal(evidence.length, 2);
    assert.ok(
      evidence.every(
        (e) =>
          e.sourceUrl === ticketUrl && (publication.evidence as any).evidenceIds.includes(e.id),
      ),
    );
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      publication.id,
    );
    assert.deepEqual(evaluateCandidate(item, candidate).changes, []);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(await db.festivalPlaylist.count(), providerJobs);

    for (const [name, html, url] of [
      ["archived", fixture.replaceAll("2027", "2026"), ticketUrl],
      ["missing", "<html><title>Temporarily unavailable</title></html>", ticketUrl],
      ["foreign", fixture, "https://foreign.example.test/tickets"],
    ]) {
      const invalid = extractFestivalCandidate(
        JSON.stringify({
          kind: TICKET_SUPPLEMENT,
          body: `<a href="${ticketUrl}">Tickets</a>`,
          ticket: { url, html },
        }),
        source,
        new Date().toISOString(),
      );
      const blocked = evaluateCandidate(await current(), invalid);
      assert.equal(blocked.publishable, false, name);
      const persisted = await persist(blocked);
      await assert.rejects(
        publishIngestionResult(db, {
          attemptId: persisted.id,
          result: blocked,
          sourceCommit: suffix,
        }),
      );
      assert.equal((await current()).ticketStatus, "available");
    }
    // A result that passed policy still cannot bypass corrupted durable evidence.
    for (const mutation of ["missing", "foreign", "value", "edition", "request", "provenance"]) {
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { ticketStatus: "UNKNOWN", ticketsUrl: null },
      });
      const clean = evaluateCandidate(await current(), candidate);
      const saved = await persist(clean);
      const where = { candidate: { attemptId: saved.id }, field: "ticketStatus" };
      if (mutation === "missing") await db.ingestionEvidence.deleteMany({ where });
      if (mutation === "foreign")
        await db.ingestionEvidence.updateMany({
          where,
          data: { sourceUrl: "https://foreign.example.test/tickets" },
        });
      if (mutation === "value")
        await db.ingestionEvidence.updateMany({ where, data: { observedValue: "sold_out" } });
      if (mutation === "edition")
        await db.ingestionCandidate.update({
          where: { attemptId: saved.id },
          data: { normalized: { ...candidate, observedEditionYears: [2026] } as any },
        });
      if (mutation === "request")
        await db.ingestionAttempt.update({
          where: { id: saved.id },
          data: { requestedUrl: "https://foreign.example.test/" },
        });
      if (mutation === "provenance") delete clean.candidate.ticketSupplement;
      const before = await db.catalogPublication.count();
      await assert.rejects(
        publishIngestionResult(db, { attemptId: saved.id, result: clean, sourceCommit: suffix }),
        /persisted official ticket evidence|publication scope does not match/,
        mutation,
      );
      assert.equal(await db.catalogPublication.count(), before, mutation);
      assert.equal((await current()).ticketStatus, "unknown", mutation);
      assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
      assert.equal(await db.festivalPlaylist.count(), providerJobs);
    }
  });
}

test("explicitly configured non-supplemental Wacken JSON-LD stock retains the existing publication path", async () => {
  const source = parserSource("wacken-open-air", {
    url: "https://www.wacken.com/custom-official-inventory",
    fetchUrl: "https://www.wacken.com/custom-official-inventory",
    strategies: ["json_ld_event"],
  });
  const html =
    '<script type="application/ld+json">' +
    JSON.stringify({
      "@type": "MusicEvent",
      name: "Wacken Open Air",
      startDate: "2027-07-28",
      endDate: "2027-07-31",
      offers: { url: source.url, availability: "https://schema.org/InStock" },
    }) +
    "</script>";
  const candidate = extractFestivalCandidate(html, source, new Date().toISOString());
  assert.equal(candidate.ticketSupplement, undefined);
  assert.equal(candidate.ticketStatus, "available");
  const current = (await readCatalog({ database: db })).festivals.find(
    (f) => f.slug === source.festivalSlug,
  )!;
  const value = evaluateCandidate(current, candidate);
  assert.equal(value.publishable, true, JSON.stringify(value.reviewReasons));
  const attempt = await persist(value);
  assert.ok(
    await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    }),
  );
  assert.equal(
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === source.festivalSlug)!
      .ticketStatus,
    "available",
  );
});

async function idaysStockAddition(name: string): Promise<IngestionResult> {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "idays" }, recordState: "CURRENT" },
  });
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketStatus: "UNKNOWN", ticketsUrl: "https://www.idays.it/" },
  });
  const value = idaysResult(name),
    gateway = "https://www.idays.it/tickets";
  value.candidate.ticketStatus = "available";
  value.candidate.ticketsUrl = gateway;
  value.changes.push(
    {
      kind: "tickets_changed",
      field: "ticketsUrl",
      before: "https://www.idays.it/",
      after: gateway,
      reviewRequired: false,
    },
    {
      kind: "ticket_status_changed",
      field: "ticketStatus",
      before: "unknown",
      after: "available",
      reviewRequired: false,
    },
  );
  for (const field of ["ticketsUrl", "ticketStatus"] as const)
    value.candidate.evidence.push({
      field,
      sourceUrl: gateway,
      observedAt: value.fetchedAt,
      excerpt: "Synthetic persisted official current concert admission inventory proof",
    });
  return value;
}
test(
  "I-Days addition and secondary ticket facts publish atomicall" +
    "y, preserving explicit provider deferral",
  async () => {
    const value = await idaysStockAddition("Synthetic Idays Inventory " + suffix),
      attempt = await persist(value);
    const before = await db.catalogPlaylistRefresh.count();
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert(publication);
    const saved = (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!;
    assert.equal(saved.ticketStatus, "available");
    assert.equal(saved.ticketsUrl, "https://www.idays.it/tickets");
    assert(saved.headliners.includes(value.changes[0].after!));
    assert.equal(publication.playlistRefreshRequested, false);
    assert.equal(await db.catalogPlaylistRefresh.count(), before);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      publication.id,
    );
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
        .reviewState,
      "PUBLISHED",
    );
  },
);
test(
  "I-Days secondary ticket proof cannot borrow primary artist e" +
    "vidence or bypass persisted stock identity",
  async () => {
    for (const drift of [
      "input-evidence",
      "persisted-evidence",
      "stored-value",
      "foreign-proof",
      "timestamp",
      "unsupported-sellout",
    ]) {
      const value = await idaysStockAddition("Synthetic Idays Stock Drift " + drift + " " + suffix);
      if (drift === "unsupported-sellout") {
        value.candidate.ticketStatus = "sold_out";
        value.changes.find((c) => c.field === "ticketStatus")!.after = "sold_out";
      }
      const attempt = await persist(value),
        c = await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } });
      if (drift === "input-evidence")
        value.candidate.evidence = value.candidate.evidence.filter(
          (e) => e.field !== "ticketStatus",
        );
      if (drift === "persisted-evidence")
        await db.ingestionEvidence.deleteMany({
          where: { candidateId: c.id, field: "ticketStatus" },
        });
      if (drift === "stored-value")
        await db.ingestionEvidence.updateMany({
          where: { candidateId: c.id, field: "ticketStatus" },
          data: { observedValue: "unknown" },
        });
      if (drift === "foreign-proof")
        value.candidate.evidence
          .filter((e) => e.field === "ticketStatus")
          .forEach((e) => (e.sourceUrl = "https://elsewhere.example/tickets"));
      if (drift === "timestamp")
        await db.ingestionEvidence.updateMany({
          where: { candidateId: c.id, field: "ticketStatus" },
          data: { observedAt: new Date("2020-01-01T00:00:00Z") },
        });
      const before = {
        artists: await db.artist.count(),
        entries: await db.lineupEntry.count(),
        jobs: await db.catalogPlaylistRefresh.count(),
        pub: await db.catalogPublication.count(),
      };
      await assert.rejects(
        publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
        /I-Days (?:ticket )?publication requires matching persisted|publication scope does not match/,
      );
      assert.deepEqual(
        {
          artists: await db.artist.count(),
          entries: await db.lineupEntry.count(),
          jobs: await db.catalogPlaylistRefresh.count(),
          pub: await db.catalogPublication.count(),
        },
        before,
      );
      assert.equal(
        (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!
          .ticketStatus,
        "unknown",
      );
      assert.equal(
        (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: c.id } })).reviewState,
        "PENDING",
      );
    }
  },
);

async function collectIdaysStock(name: string) {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "idays" }, recordState: "CURRENT" },
  });
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { ticketStatus: "UNKNOWN", ticketsUrl: "https://www.idays.it/" },
  });
  const home = (
    await readFile(new URL("./fixtures/idays/home-noah-2027.html", import.meta.url), "utf8")
  ).replaceAll("Noah Kahan", name);
  const tickets = await readFile(
    new URL("./fixtures/idays/tickets-2027.html", import.meta.url),
    "utf8",
  );
  const source = parserSource("idays", {
    url: "https://www.idays.it/",
    strategies: ["json_ld_event", "html_fallback"],
  });
  const calls: string[] = [];
  const fetched = await fetchSource(source, {
    maxAttempts: 1,
    fetchImpl: async (url) => {
      const target = String(url);
      calls.push(target);
      assert([source.url, "https://www.idays.it/tickets"].includes(target));
      return new Response(target === source.url ? home : tickets, {
        headers: { "content-type": "text/html" },
      });
    },
  });
  assert.equal(fetched.response.ok, true);
  assert.deepEqual(calls, [source.url, "https://www.idays.it/tickets"]);
  const candidate = extractFestivalCandidate(
    await fetched.response.text(),
    source,
    new Date().toISOString(),
  );
  assert.equal(candidate.ticketStatus, "available");
  assert.deepEqual(candidate.warnings, []);
  assert(
    candidate.evidence.some(
      (e) => e.field === "ticketStatus" && e.sourceUrl === "https://www.idays.it/tickets",
    ),
  );
  const current = (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!;
  const value = evaluateCandidate(current, candidate);
  assert.equal(value.publishable, true);
  assert.deepEqual(value.reviewReasons, []);
  return value;
}
test(
  "I-Days actual collector to candidate, durable proof, publish" +
    "er and public readback supports combined and ticket-only rep" +
    "lay",
  async () => {
    const name = "Synthetic Idays Collected " + suffix;
    const combined = await collectIdaysStock(name),
      jobs = await db.catalogPlaylistRefresh.count();
    assert(combined.changes.some((c) => c.kind === "headliner_added" && c.after === name));
    assert(combined.changes.some((c) => c.field === "ticketStatus"));
    const first = await persist(combined),
      publication = await publishIngestionResult(db, {
        attemptId: first.id,
        result: combined,
        sourceCommit: suffix,
      });
    assert(publication);
    const saved = (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!;
    assert.equal(saved.ticketStatus, "available");
    assert.equal(saved.ticketsUrl, "https://www.idays.it/tickets");
    assert(saved.headliners.includes(name));
    assert.equal(publication.playlistRefreshRequested, false);
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: first.id,
          result: combined,
          sourceCommit: suffix,
        })
      )?.id,
      publication.id,
    );
    const ticketOnly = await collectIdaysStock(name);
    assert(ticketOnly.changes.length > 0);
    assert(ticketOnly.changes.every((c) => ["ticketStatus", "ticketsUrl"].includes(c.field)));
    const second = await persist(ticketOnly),
      secondPub = await publishIngestionResult(db, {
        attemptId: second.id,
        result: ticketOnly,
        sourceCommit: suffix,
      });
    assert(secondPub);
    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: second.id,
          result: ticketOnly,
          sourceCommit: suffix,
        })
      )?.id,
      secondPub.id,
    );
    assert.equal(
      (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!.ticketStatus,
      "available",
    );
    assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
  },
);
test("I-Days collected ticket-only changes cannot bypass persisted secondary-proof validation", async () => {
  const name = "Synthetic Idays Collected " + suffix;
  for (const drift of [
    "input-proof",
    "persisted-proof",
    "stored-value",
    "foreign-proof",
    "timestamp",
  ]) {
    const value = await collectIdaysStock(name);
    assert(value.changes.every((c) => ["ticketStatus", "ticketsUrl"].includes(c.field)));
    const attempt = await persist(value),
      stored = await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } });
    if (drift === "input-proof")
      value.candidate.evidence = value.candidate.evidence.filter((e) => e.field !== "ticketStatus");
    if (drift === "persisted-proof")
      await db.ingestionEvidence.deleteMany({
        where: { candidateId: stored.id, field: "ticketStatus" },
      });
    if (drift === "stored-value")
      await db.ingestionEvidence.updateMany({
        where: { candidateId: stored.id, field: "ticketStatus" },
        data: { observedValue: "unknown" },
      });
    if (drift === "foreign-proof")
      value.candidate.evidence
        .filter((e) => e.field === "ticketStatus")
        .forEach((e) => (e.sourceUrl = "https://untrusted.example/tickets"));
    if (drift === "timestamp")
      await db.ingestionEvidence.updateMany({
        where: { candidateId: stored.id, field: "ticketStatus" },
        data: { observedAt: new Date("2020-01-01") },
      });
    const counts = () =>
      Promise.all([
        db.artist.count(),
        db.lineupEntry.count(),
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
      ]);
    const before = await counts();
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      new RegExp(
        "(?:I-Days ticket publication requires matching persisted|Tic" +
          "ket supplement publication requires matching persisted offic" +
          "ial ticket evidence)|publication scope does not match",
        "",
      ),
    );
    assert.deepEqual(await counts(), before);
    const after = (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!;
    assert.equal(after.ticketStatus, "unknown");
    assert.equal(after.ticketsUrl, "https://www.idays.it/");
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: stored.id } })).reviewState,
      "PENDING",
    );
  }
});

test("I-Days direct ticketsUrl-only publication validates durable proof and atomically rejects drift", async () => {
  const oldUrl = "https://www.idays.it/old-tickets";
  for (const drift of ["none", "missing", "value", "source", "timestamp"]) {
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "idays" }, recordState: "CURRENT" },
    });
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "AVAILABLE", ticketsUrl: oldUrl },
    });
    const source = parserSource("idays", {
      url: "https://www.idays.it/tickets",
      strategies: ["html_fallback"],
    });
    const html = await readFile(
      new URL("./fixtures/idays/tickets-2027.html", import.meta.url),
      "utf8",
    );
    const calls: string[] = [];
    const fetched = await fetchSource(source, {
      maxAttempts: 1,
      fetchImpl: async (url) => {
        calls.push(String(url));
        return new Response(html, { headers: { "content-type": "text/html" } });
      },
    });
    assert.deepEqual(calls, [source.url]);
    assert(fetched.response.ok);
    const candidate = extractFestivalCandidate(
      await fetched.response.text(),
      source,
      new Date().toISOString(),
    );
    assert.equal(candidate.ticketSupplement, undefined);
    const current = (await readCatalog({ database: db })).festivals.find(
      (f) => f.slug === "idays",
    )!;
    const value = evaluateCandidate(current, candidate);
    assert(value.publishable);
    assert.equal(value.changes.length, 1);
    assert.equal(value.changes[0].field, "ticketsUrl");
    const attempt = await persist(value),
      stored = await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } });
    const where = { candidateId: stored.id, field: "ticketsUrl" };
    if (drift === "missing") await db.ingestionEvidence.deleteMany({ where });
    if (drift === "value")
      await db.ingestionEvidence.updateMany({ where, data: { observedValue: oldUrl } });
    if (drift === "source")
      await db.ingestionEvidence.updateMany({
        where,
        data: { sourceUrl: "https://foreign.example/tickets" },
      });
    if (drift === "timestamp")
      await db.ingestionEvidence.updateMany({
        where,
        data: { observedAt: new Date("2020-01-01") },
      });
    const counts = () =>
      Promise.all([
        db.artist.count(),
        db.lineupEntry.count(),
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
      ]);
    const before = await counts();
    if (drift === "none") {
      const publication = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert(publication);
      assert.equal(
        (await readCatalog({ database: db })).festivals.find((f) => f.slug === "idays")!.ticketsUrl,
        source.url,
      );
      assert.equal(
        (
          await publishIngestionResult(db, {
            attemptId: attempt.id,
            result: value,
            sourceCommit: suffix,
          })
        )?.id,
        publication.id,
      );
      assert.deepEqual(await counts(), [before[0], before[1], before[2] + 1, before[3]]);
    } else {
      await assert.rejects(
        publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
        /I-Days ticket publication requires matching persisted|publication scope does not match/,
      );
      assert.deepEqual(await counts(), before);
      const after = (await readCatalog({ database: db })).festivals.find(
        (f) => f.slug === "idays",
      )!;
      assert.equal(after.ticketsUrl, oldUrl);
      assert.equal(after.ticketStatus, "available");
      assert.equal(
        (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: stored.id } })).reviewState,
        "PENDING",
      );
    }
  }
});

test("Roskilde actual collector→durable proof→publication/public read/replay and adversarial rollback", async () => {
  const html = await readFile(
    new URL("./fixtures/roskilde/tickster-products.html", import.meta.url),
    "utf8",
  );
  const init =
    "<title>Roskilde Festival - Tickster</title><h3>Partout</h3><p>Alle otte dage på Roskilde Festival 2027.</p>";
  const read = async () =>
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === "roskilde")!;
  for (const drift of [
    "none",
    "missing",
    "value",
    "source",
    "time",
    "hash",
    "excerpt",
    "normalized",
    "http",
    "final",
    "requested",
    "future",
    "expired",
    "source-strip",
    "slug-source-strip",
    "extra-date",
    "stale",
  ]) {
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "roskilde" }, recordState: "CURRENT" },
    });
    const oldUrl = "https://www.roskilde-festival.dk/";
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "UNKNOWN", ticketsUrl: oldUrl },
    });
    const beforeFestival = await read();
    const candidate = await collectRoskildeStock({
      fetch: (async (url: string | URL | Request) => {
        const text = String(url) === ROSKILDE_PRODUCTS_URL ? html : init;
        const response = new Response(text, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
        Object.defineProperty(response, "url", { value: String(url) });
        return response;
      }) as typeof fetch,
    });
    if (drift === "future" || drift === "expired") {
      candidate.fetchedAt = new Date(
        Date.now() + (drift === "future" ? 120_000 : -172_800_000),
      ).toISOString();
      candidate.evidence.forEach((e) => (e.observedAt = candidate.fetchedAt));
    }
    if (drift === "extra-date") {
      candidate.startDate = "2027-01-01";
      candidate.evidence.push({
        field: "startDate",
        sourceUrl: ROSKILDE_PRODUCTS_URL,
        observedAt: candidate.fetchedAt,
        excerpt: "unsupported date",
      });
    }
    const value = evaluateCandidate(beforeFestival, candidate);
    // Simulate a compromised policy-approved payload: the durable stock gate
    // must independently forbid seller date changes even with forged approval.
    if (drift === "extra-date") {
      value.publishable = true;
      value.reviewReasons = [];
      value.changes.forEach((c) => (c.reviewRequired = false));
    }
    assert(value.publishable, JSON.stringify(value.reviewReasons));
    const attempt = await persist(value);
    // Receipt completion is real wall time even for a forged future/expired
    // observation. Do not poison independent health ordering with fake receipts.
    await db.ingestionAttempt.update({
      where: { id: attempt.id },
      data: { startedAt: new Date(), endedAt: new Date() },
    });
    const saved = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    const where = { candidateId: saved.id, field: "ticketStatus" };
    if (drift === "missing") await db.ingestionEvidence.deleteMany({ where });
    if (drift === "value")
      await db.ingestionEvidence.updateMany({ where, data: { observedValue: "unknown" } });
    if (drift === "source")
      await db.ingestionEvidence.updateMany({ where, data: { sourceUrl: oldUrl } });
    if (drift === "time")
      await db.ingestionEvidence.updateMany({ where, data: { observedAt: new Date(0) } });
    if (drift === "hash")
      await db.ingestionEvidence.updateMany({ where, data: { contentHash: "corrupt" } });
    if (drift === "excerpt")
      await db.ingestionEvidence.updateMany({ where, data: { excerpt: "changed" } });
    if (drift === "normalized")
      await db.ingestionCandidate.update({
        where: { id: saved.id },
        data: { normalized: { ...candidate, ticketStatus: "unknown" } },
      });
    if (drift === "http")
      await db.ingestionAttempt.update({ where: { id: attempt.id }, data: { httpStatus: 403 } });
    if (drift === "final")
      await db.ingestionAttempt.update({ where: { id: attempt.id }, data: { finalUrl: oldUrl } });
    if (drift === "requested")
      await db.ingestionAttempt.update({
        where: { id: attempt.id },
        data: { requestedUrl: oldUrl },
      });
    if (["source-strip", "slug-source-strip"].includes(drift)) {
      value.sourceUrl = oldUrl;
      value.candidate.sourceUrl = oldUrl;
      if (drift === "slug-source-strip") {
        value.festivalSlug = "synthetic-fest";
        value.candidate.festivalSlug = "synthetic-fest";
      }
    }
    if (drift === "stale")
      await db.festivalEdition.update({ where: { id: edition.id }, data: { ticketStatus: "LOW" } });
    const counts = () =>
      Promise.all([
        db.artist.count(),
        db.lineupEntry.count(),
        db.catalogPublication.count(),
        db.catalogPlaylistRefresh.count(),
      ]);
    const before = await counts();
    if (drift === "none") {
      const publication = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert(publication);
      const replay = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert(replay);
      assert.equal(replay.id, publication.id);
      const after = await read();
      assert.equal(after.ticketStatus, "available");
      assert.equal(after.ticketsUrl, ROSKILDE_PRODUCTS_URL);
      assert.equal(after.startDate, beforeFestival.startDate);
      assert.equal(after.endDate, beforeFestival.endDate);
      assert.deepEqual(after.lineup, beforeFestival.lineup);
      assert.deepEqual(await counts(), [before[0], before[1], before[2] + 1, before[3]]);
      const proofs = await db.ingestionEvidence.findMany({ where: { candidateId: saved.id } });
      assert.equal(proofs.length, 2);
      assert.doesNotMatch(JSON.stringify(proofs), /cookie|session=|quantity[0-9]/i);
    } else {
      await assert.rejects(
        publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
        {
          future: /Ingestion observation time is later than the completed attempt or current time/,
          stale: /Stale/,
          requested: /Ingestion publication scope does not match/,
          "source-strip": /Ingestion publication scope does not match/,
          "slug-source-strip": /Ingestion publication scope does not match/,
        }[drift] ?? /Stock publication requires/,
        drift,
      );
      assert.deepEqual(await counts(), before);
      const after = await read();
      assert.equal(after.ticketStatus, drift === "stale" ? "low" : "unknown");
      assert.equal(after.ticketsUrl, oldUrl);
      assert.equal(after.startDate, beforeFestival.startDate);
      assert.equal(after.endDate, beforeFestival.endDate);
      assert.equal(
        (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: saved.id } })).reviewState,
        "PENDING",
      );
    }
  }
});

test("Roskilde audit-only invocation preserves health and rejects wrong targets", async () => {
  const { recordRoskildeStockAttempt } =
    await import("../lib/ingestion/roskilde-stock-invocation.ts");
  const html = await readFile(
    new URL("./fixtures/roskilde/tickster-products.html", import.meta.url),
    "utf8",
  );
  const init =
    "<title>Roskilde Festival - Tickster</title><h3>Partout</h3><p>Alle otte dage på Roskilde Festival 2027.</p>";
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "roskilde" }, recordState: "CURRENT" },
  });
  const officialUrl = "https://www.roskilde-festival.dk/";
  const festival = await db.festival.findUniqueOrThrow({ where: { id: edition.festivalId } });
  await db.festival.update({ where: { id: festival.id }, data: { officialUrl } });
  const read = async () =>
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === "roskilde")!;
  const snapshot = async () => ({
    festival: await read(),
    publications: await db.catalogPublication.count(),
    jobs: await db.catalogPlaylistRefresh.count(),
    primary: await db.ingestionSourceState.findUnique({ where: { festivalSlug: "roskilde" } }),
  });
  const before = await snapshot();
  const options = {
    sourceCommit: "abcdef1234567",
    fetch: (async (url: string | URL | Request) => {
      const response = new Response(String(url) === ROSKILDE_PRODUCTS_URL ? html : init, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "session=synthetic-private; Path=/; Secure",
        },
      });
      Object.defineProperty(response, "url", { value: String(url) });
      return response;
    }) as typeof fetch,
  };
  try {
    const good = await recordRoskildeStockAttempt(db, options);
    assert.notEqual(good.status, "FAILED");
    assert.equal(good.consecutiveFailures, 0);
    assert.ok(good.lastSuccessfulExtraction);
    assert.deepEqual(await snapshot(), before);
    const row = await db.ingestionAttempt.findUniqueOrThrow({
      where: { id: good.attemptId },
      include: { candidate: { include: { evidence: true } } },
    });
    assert.equal(row.requestedUrl, ROSKILDE_PRODUCTS_URL);
    assert.equal(row.finalUrl, ROSKILDE_PRODUCTS_URL);
    assert.equal(row.httpStatus, 200);
    assert.equal(row.candidate?.reviewState, "PENDING");
    assert.equal(row.candidate?.evidence.length, 2);
    assert.doesNotMatch(JSON.stringify(row), /synthetic-private|set-cookie|<html/i);
    for (const fetch of [
      async () => new Response("blocked", { status: 403 }),
      async () => {
        throw Error("private.invalid/?token=do-not-store");
      },
    ]) {
      const failed = await recordRoskildeStockAttempt(db, { ...options, fetch });
      assert.equal(failed.status, "FAILED");
      assert.equal(failed.error, "Roskilde stock collection failed");
      assert.ok(failed.consecutiveFailures > 0);
      assert.equal(failed.lastSuccessfulExtraction, good.lastSuccessfulExtraction);
      const failedRow = await db.ingestionAttempt.findUniqueOrThrow({
        where: { id: failed.attemptId },
        include: { candidate: true },
      });
      assert.equal(failedRow.candidate, null);
      assert.equal(failedRow.httpStatus, null);
      assert.doesNotMatch(JSON.stringify(failedRow), /do-not-store|private.invalid/);
      assert.equal(
        (await db.ingestionRun.findUniqueOrThrow({ where: { id: failedRow.runId } })).status,
        "FAILED",
      );
      assert.deepEqual(await snapshot(), before);
    }
    const recovered = await recordRoskildeStockAttempt(db, options);
    assert.equal(recovered.consecutiveFailures, 0);
    assert.ok(recovered.lastSuccessfulExtraction);
    assert.deepEqual(await snapshot(), before);
    const runCount = await db.ingestionRun.count();
    let fetched = false;
    const forbiddenFetch: typeof fetch = async () => {
      fetched = true;
      throw Error();
    };
    await assert.rejects(
      recordRoskildeStockAttempt(db, { sourceCommit: "invalid", fetch: forbiddenFetch }),
      /commit/,
    );
    await db.festivalEdition.update({ where: { id: edition.id }, data: { year: 2028 } });
    await assert.rejects(
      recordRoskildeStockAttempt(db, { ...options, fetch: forbiddenFetch }),
      /2027/,
    );
    await db.festivalEdition.update({ where: { id: edition.id }, data: { year: 2027 } });
    await db.festival.update({
      where: { id: festival.id },
      data: { officialUrl: "https://foreign.invalid/" },
    });
    await assert.rejects(
      recordRoskildeStockAttempt(db, { ...options, fetch: forbiddenFetch }),
      /2027/,
    );
    assert.equal(fetched, false);
    assert.equal(await db.ingestionRun.count(), runCount);
  } finally {
    await db.festivalEdition.update({ where: { id: edition.id }, data: { year: edition.year } });
    await db.festival.update({
      where: { id: festival.id },
      data: { officialUrl: festival.officialUrl },
    });
  }
});

test("PolandRock admission publishes with durable proof and rejects drift or stale writes", async () => {
  const { POLANDROCK_NEWSROOM } = await import("../lib/ingestion/adapters/polandrock-admission.ts");
  const source = {
    festivalSlug: "polandrock",
    url: POLANDROCK_NEWSROOM,
    strategies: ["html_fallback"] as const,
    editionYear: 2027,
    refreshPolicy: "daily" as const,
    enabled: true,
  };
  const html = await readFile(
    new URL("./fixtures/official-markup/polandrock-admission.html", import.meta.url),
    "utf8",
  );
  const festival = await db.festival.upsert({
    where: { slug: "polandrock" },
    create: {
      slug: "polandrock",
      name: "Synthetic PolandRock",
      country: "Testland",
      countryCode: "PL",
      officialUrl: "https://polandrockfestival.pl/",
      genres: [],
    },
    update: {},
  });
  const edition = await db.festivalEdition.upsert({
    where: { festivalId_year: { festivalId: festival.id, year: 2027 } },
    create: {
      festivalId: festival.id,
      year: 2027,
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      startDate: new Date("2027-07-29"),
      endDate: new Date("2027-07-31"),
      sourceUpdatedAt: new Date(),
    },
    update: { ticketStatus: "UNKNOWN" },
  });
  const current = async () =>
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === "polandrock")!;
  const aliasArtists = await db.artist.findMany({
    select: { id: true, slug: true, name: true, aliases: true },
  });
  assert.ok(aliasArtists.length > 0);
  const make = async () => {
    const calls: string[] = [];
    const response = await fetchSource(
      { ...source, strategies: [...source.strategies] },
      {
        maxAttempts: 1,
        fetchImpl: async (u) => {
          calls.push(String(u));
          return new Response(html);
        },
      },
    );
    assert.deepEqual(calls, [source.url]);
    const c = extractFestivalCandidate(
      await response.response.text(),
      { ...source, strategies: [...source.strategies] },
      new Date().toISOString(),
    );
    const r = evaluateCandidate(await current(), c, aliasArtists);
    assert.deepEqual(r.reviewReasons, []);
    return r;
  };
  const counts = () =>
    Promise.all([
      db.catalogPublication.count(),
      db.catalogPlaylistRefresh.count(),
      db.festivalPlaylist.count(),
    ]);
  for (const drift of [
    "none",
    "missing",
    "source",
    "time",
    "value",
    "normalized-year",
    "stripped-source",
    "stripped-slug",
    "redirected",
    "stale",
  ]) {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "UNKNOWN" },
    });
    const value = await make(),
      attempt = await persist(value);
    const saved = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    const where = { candidateId: saved.id, field: "ticketStatus" };
    if (drift === "missing") await db.ingestionEvidence.deleteMany({ where });
    if (drift === "source")
      await db.ingestionEvidence.updateMany({
        where,
        data: { sourceUrl: "https://foreign.test/" },
      });
    if (drift === "time")
      await db.ingestionEvidence.updateMany({
        where,
        data: { observedAt: new Date("2020-01-01") },
      });
    if (drift === "value")
      await db.ingestionEvidence.updateMany({ where, data: { observedValue: "available" } });
    if (drift === "normalized-year")
      await db.ingestionCandidate.update({
        where: { id: saved.id },
        data: { normalized: { ...(saved.normalized as any), observedEditionYears: [2026] } },
      });
    if (drift === "stripped-source") {
      value.sourceUrl = "https://polandrockfestival.pl/";
      value.candidate.sourceUrl = value.sourceUrl;
    }
    if (drift === "stripped-slug") {
      value.festivalSlug = "synthetic-fest";
      value.candidate.festivalSlug = "synthetic-fest";
    }
    if (drift === "redirected")
      await db.ingestionAttempt.update({
        where: { id: attempt.id },
        data: { finalUrl: "https://foreign.test/" },
      });
    if (drift === "stale")
      await db.festivalEdition.update({
        where: { id: edition.id },
        data: { ticketStatus: "SOLD_OUT" },
      });
    const before = await counts();
    if (drift === "none") {
      const pub = await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      });
      assert(pub);
      assert.equal((await current()).ticketStatus, "free");
      assert.deepEqual((await make()).changes, []);
      assert.equal(
        (
          await publishIngestionResult(db, {
            attemptId: attempt.id,
            result: value,
            sourceCommit: suffix,
          })
        )?.id,
        pub.id,
      );
      assert.deepEqual(await counts(), [before[0] + 1, before[1], before[2]]);
    } else {
      await assert.rejects(
        publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
        /Free admission publication|Stale ticketStatus|Ingestion publication scope does not match/,
      );
      assert.deepEqual(await counts(), before);
      assert.equal((await current()).ticketStatus, drift === "stale" ? "sold_out" : "unknown");
      assert.equal(
        (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: saved.id } })).reviewState,
        "PENDING",
      );
    }
  }
});

test("invalid dates cannot publish or replace the last verified edition range", async () => {
  const slug = "synthetic-fest";
  const where = { festival: { slug }, recordState: "CURRENT" as const };
  const before = await db.festivalEdition.findFirstOrThrow({ where });
  const start = before.startDate!.toISOString().slice(0, 10);
  const end = before.endDate!.toISOString().slice(0, 10);
  const assertUnchanged = async () => {
    const after = await db.festivalEdition.findUniqueOrThrow({ where: { id: before.id } });
    assert.deepEqual(
      [after.startDate, after.endDate, after.sourceUpdatedAt],
      [before.startDate, before.endDate, before.sourceUpdatedAt],
    );
  };

  for (const [after, reason] of [
    ["2027-02-29", /valid calendar dates/],
    ["2028-01-01", /match the edition year/],
    ["2027-01-01", /end date cannot precede/],
  ] as const) {
    const value = result("Unused", {
      changes: [
        { kind: "date_changed", field: "endDate", before: end, after, reviewRequired: false },
      ],
    });
    const attempt = await persist(value);
    const candidate = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    await assert.rejects(
      publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      reason,
    );
    assert.equal(
      await db.catalogPublication.findUnique({ where: { sourceId: `ingestion:${candidate.id}` } }),
      null,
    );
    assert.equal(
      (await db.ingestionCandidate.findUniqueOrThrow({ where: { id: candidate.id } })).reviewState,
      "PENDING",
    );
    await assertUnchanged();
  }

  const adminId = randomUUID();
  await assert.rejects(
    db.$transaction((tx) =>
      publishAdminFestivalChange(tx, {
        change: {
          id: adminId,
          resourceKey: slug,
          field: "endDate",
          beforeValue: end,
          afterValue: 20270601,
          sourceEvidence: {},
          parserRunId: null,
        },
        actorLabel: "test",
      }),
    ),
    /valid calendar dates/,
  );
  assert.equal(
    await db.catalogPublication.findUnique({ where: { sourceId: `admin:${adminId}` } }),
    null,
  );
  await assertUnchanged();

  const value = result("Unused", {
    changes: [
      {
        kind: "date_changed",
        field: "startDate",
        before: start,
        after: "2027-11-10",
        reviewRequired: false,
      },
      {
        kind: "date_changed",
        field: "endDate",
        before: end,
        after: "2027-11-13",
        reviewRequired: false,
      },
    ],
  });
  const attempt = await persist(value);
  try {
    const publication = await publishIngestionResult(db, {
      attemptId: attempt.id,
      result: value,
      sourceCommit: suffix,
    });
    assert.deepEqual(publication?.fields, ["startDate", "endDate"]);
    assert.equal(publication?.playlistRefreshRequested, false);
    const visible = (await readCatalog({ database: db })).festivals.find(
      (festival) => festival.slug === slug,
    );
    assert.deepEqual([visible?.startDate, visible?.endDate], ["2027-11-10", "2027-11-13"]);
    const { readSocialPreview } = await import("../lib/catalog/social-preview.ts");
    const { festivalPreviewDate } = await import("../lib/social-preview.ts");
    assert.equal(
      (await readSocialPreview("festivals", slug, "en", 2027))?.detail,
      festivalPreviewDate(2027, "en", { startDate: "2027-11-10", endDate: "2027-11-13" }),
    );

    assert.equal(
      (
        await publishIngestionResult(db, {
          attemptId: attempt.id,
          result: value,
          sourceCommit: suffix,
        })
      )?.id,
      publication?.id,
    );
  } finally {
    await db.festivalEdition.update({
      where: { id: before.id },
      data: {
        startDate: before.startDate,
        endDate: before.endDate,
        sourceUpdatedAt: before.sourceUpdatedAt,
      },
    });
  }
});

test("social previews show parser-backed approved dates but not unsupported edits", async (t) => {
  const slug = `preview-admin-${suffix}`;
  await seedCatalog(db, {
    ...catalogSeed,
    editions: [{ ...catalogSeed.editions[1], slug, endDate: "2027-06-13" }],
    festivals: [
      {
        ...catalogSeed.festivals[0],
        slug,
        status: "tba",
        startDate: "2027-06-10",
        endDate: "2027-06-13",
      },
    ],
  });
  const actor = await db.user.create({ data: { email: `${slug}@example.test` } });
  const sourceUrl = "https://festival.example.test/";
  const checkedAt = new Date();
  const run = await db.adminParserRun.create({
    data: {
      festivalSlug: slug,
      sourceId: sourceUrl,
      adapter: "fixture",
      startedAt: checkedAt,
      finishedAt: checkedAt,
      status: "SUCCEEDED",
      log: [],
    },
  });
  const { decideChange, refreshFestival } = await import("../lib/admin-store.ts");
  const { db: applicationDb } = await import("../lib/db.ts");
  const { readSocialPreview } = await import("../lib/catalog/social-preview.ts");
  const { festivalPreviewDate } = await import("../lib/social-preview.ts");
  const preview = async () => (await readSocialPreview("festivals", slug, "en", 2027))?.detail;
  const approve = async (baseRevision: number, beforeValue: string, afterValue: string) => {
    const change = await db.adminChange.create({
      data: {
        resourceKind: "FESTIVAL",
        resourceKey: slug,
        field: "startDate",
        beforeValue,
        afterValue,
        baseRevision,
        sourceEvidence: [],
      },
    });
    await decideChange(change.id, "approve", actor);
  };

  try {
    assert.equal(await preview(), festivalPreviewDate(2027, "en", null));
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug }, year: 2027 },
      select: { id: true, festivalId: true },
    });
    const observedAt = new Date();
    await db.$transaction((tx) =>
      publishAgentFestivalResolution(tx, {
        editionId: edition.id,
        festivalSlug: slug,
        sourceId: `openclaw:${slug}`,
        reason: "Fixture-backed date review",
        facts: { startDate: "2027-06-09" },
        evidence: [
          {
            field: "startDate",
            url: sourceUrl,
            checkedAt: observedAt.toISOString(),
            contentHash: "a".repeat(64),
            excerpt: "2027-06-09",
          },
        ],
        reviewedAt: observedAt,
      }),
    );
    assert.equal(await preview(), festivalPreviewDate(2027, "en", { startDate: "2027-06-09" }));
    await db.festivalSource.create({
      data: {
        festivalSlug: slug,
        festivalId: edition.festivalId,
        editionId: edition.id,
        editionYear: 2027,
        url: sourceUrl,
        strategies: ["html_fallback"],
        parserKey: "html_fallback",
        enabled: true,
        refreshPolicy: "daily",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
      },
    });
    const fetchFixture = t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, sourceUrl);
      return new Response('<meta property="event:start_time" content="2027-06-11">');
    });
    try {
      const refresh = await refreshFestival(slug, actor, 2027);
      assert.equal(refresh.queued, 1);
      assert.equal(fetchFixture.mock.callCount(), 1);
      const change = await db.adminChange.findFirstOrThrow({
        where: {
          parserRunId: refresh.id,
          resourceKey: slug,
          field: "startDate",
          status: "PENDING",
        },
      });
      assert.equal(change.afterValue, "2027-06-11");
      await decideChange(change.id, "approve", actor);
    } finally {
      fetchFixture.mock.restore();
    }
    assert.equal(await preview(), festivalPreviewDate(2027, "en", { startDate: "2027-06-11" }));
    await approve(1, "2027-06-11", "2027-06-12");
    assert.equal(await preview(), festivalPreviewDate(2027, "en", null));

    const headliner = `Fixture Preview Headliner ${suffix}`;
    const replacement = `Unsupported Preview Headliner ${suffix}`;
    const headliners = async () =>
      (await readSocialPreview("festivals", slug, "en", 2027))?.headliners;
    const approveHeadliners = async (
      beforeValue: string[],
      afterValue: string[],
      backed: boolean,
    ) => {
      const revision = await db.adminResourceState.findUnique({
        where: { resourceKind_resourceKey: { resourceKind: "FESTIVAL", resourceKey: slug } },
      });
      const change = await db.adminChange.create({
        data: {
          resourceKind: "FESTIVAL",
          resourceKey: slug,
          field: "headliners",
          beforeValue,
          afterValue,
          baseRevision: revision?.revision ?? 0,
          sourceEvidence: backed
            ? {
                kind: "scoped-refresh",
                refreshId: run.id,
                editionId: edition.id,
                editionYear: 2027,
                evidence: [{ field: "headliners", sourceUrl }],
              }
            : [],
          parserRunId: backed ? run.id : null,
        },
      });
      await decideChange(change.id, "approve", actor);
    };
    const alias = `Alias ${suffix}`;
    await db.artist.create({
      data: {
        slug: `canonical-preview-${suffix}`,
        name: headliner,
        aliases: [alias],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    assert.equal(await headliners(), undefined);
    await approveHeadliners(catalogSeed.festivals[0].headliners, [alias], true);
    assert.deepEqual(await headliners(), [headliner]);
    await approveHeadliners([headliner], [headliner, replacement], false);
    assert.equal(await headliners(), undefined);

    const verified = `Later Verified Headliner ${suffix}`;
    const billing = `Official Billing ${suffix}`;
    await db.artist.create({
      data: {
        slug: `verified-preview-${suffix}`,
        name: verified,
        aliases: [billing],
        genres: [],
        identityState: "UNRESOLVED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
      },
    });
    const value = result(billing);
    value.festivalSlug = slug;
    value.candidate.festivalSlug = slug;
    value.candidate.headliners = [billing];
    delete value.candidate.lineup;
    value.candidate.evidence[0].field = "headliners";
    value.changes = [
      { kind: "headliner_added", field: "headliners", after: billing, reviewRequired: false },
    ];
    const attempt = await persist(value);
    assert.ok(
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      }),
    );
    assert.deepEqual(await headliners(), [verified]);
  } finally {
    await applicationDb.$disconnect();
  }
});

test("admin parser approval retains the source check time rather than the approval time", async () => {
  const slug = "synthetic-fest";
  const source = "https://festival.example.test/tickets";
  const startedAt = new Date("2026-01-01T10:00:00Z");
  const finishedAt = new Date("2026-01-01T10:01:00Z");
  const rollback = new Error("rollback source-check fixture");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, recordState: "CURRENT" },
      });
      await tx.festivalEdition.update({
        where: { id: edition.id },
        data: { sourceUpdatedAt: startedAt },
      });
      const run = await tx.adminParserRun.create({
        data: {
          festivalSlug: slug,
          sourceId: source,
          adapter: "fixture",
          status: "SUCCEEDED",
          startedAt,
          finishedAt,
          log: [],
        },
      });
      const change = {
        id: randomUUID(),
        resourceKey: slug,
        field: "ticketsUrl",
        beforeValue: edition.ticketsUrl,
        afterValue: source,
        sourceEvidence: {
          kind: "scoped-refresh",
          refreshId: randomUUID(),
          editionId: edition.id,
          editionYear: edition.year,
          evidence: [],
        },
        parserRunId: run.id,
      };
      for (const data of [
        { status: "FAILED" as const },
        { status: "SUCCEEDED" as const, festivalSlug: "different-festival" },
      ]) {
        await tx.adminParserRun.update({ where: { id: run.id }, data });
        await assert.rejects(
          publishAdminFestivalChange(tx, { actorLabel: "synthetic-review", change }),
          /no completed source check for this festival/,
        );
        assert.equal(
          await tx.catalogPublication.findUnique({ where: { sourceId: `admin:${change.id}` } }),
          null,
        );
      }
      await tx.adminParserRun.update({
        where: { id: run.id },
        data: { status: "SUCCEEDED", festivalSlug: slug },
      });
      const publication = await publishAdminFestivalChange(tx, {
        actorLabel: "synthetic-review",
        change,
      });
      assert.deepEqual(publication?.fields, ["ticketsUrl"]);
      const current = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.equal(current.ticketsUrl, source);
      assert.deepEqual(current.sourceUpdatedAt, finishedAt);
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("publishing a changed festival city advances the current edition's source freshness", async () => {
  const slug = "synthetic-fest";
  const source = "https://festival.example.test/";
  const startedAt = new Date("2026-01-01T10:00:00Z");
  const finishedAt = new Date("2026-01-01T10:01:00Z");
  const rollback = new Error("rollback city freshness fixture");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, recordState: "CURRENT" },
        include: { festival: true },
      });
      await tx.festivalEdition.update({
        where: { id: edition.id },
        data: { sourceUpdatedAt: startedAt },
      });
      const run = await tx.adminParserRun.create({
        data: {
          festivalSlug: slug,
          sourceId: source,
          adapter: "fixture",
          status: "SUCCEEDED",
          startedAt,
          finishedAt,
          log: [],
        },
      });
      const change = {
        id: randomUUID(),
        resourceKey: slug,
        field: "city",
        beforeValue: edition.festival.city,
        afterValue: "Synthetic Harbour",
        sourceEvidence: {
          kind: "scoped-refresh",
          refreshId: randomUUID(),
          editionId: edition.id,
          editionYear: edition.year,
          evidence: [],
        },
        parserRunId: run.id,
      };
      const publication = await publishAdminFestivalChange(tx, {
        actorLabel: "synthetic-review",
        change,
      });
      assert.deepEqual(publication?.fields, ["city"]);
      const current = await tx.festivalEdition.findUniqueOrThrow({
        where: { id: edition.id },
        include: { festival: true },
      });
      assert.equal(current.festival.city, change.afterValue);
      assert.deepEqual(current.sourceUpdatedAt, finishedAt);
      const noOp = await publishAdminFestivalChange(tx, {
        actorLabel: "synthetic-review",
        change: {
          ...change,
          id: randomUUID(),
          beforeValue: change.afterValue,
          afterValue: `  ${change.afterValue}  `,
          parserRunId: null,
        },
      });
      assert.equal(noOp, null);
      assert.deepEqual(
        (await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).sourceUpdatedAt,
        finishedAt,
      );
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("an already unknown date does not record a new catalogue publication", async () => {
  const slug = "synthetic-fest";
  const rollback = new Error("rollback blank-date fixture");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, recordState: "CURRENT" },
      });
      const observedAt = new Date("2026-01-01T10:00:00Z");
      const endDate = new Date("2027-06-13");
      await tx.festivalEdition.update({
        where: { id: edition.id },
        data: {
          startDate: null,
          endDate,
          sourceUpdatedAt: observedAt,
        },
      });
      const change = {
        id: randomUUID(),
        resourceKey: slug,
        field: "startDate",
        beforeValue: null,
        afterValue: "",
        sourceEvidence: [],
        parserRunId: null,
      };
      assert.equal(
        await publishAdminFestivalChange(tx, { actorLabel: "synthetic-review", change }),
        null,
      );
      const unchanged = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.deepEqual(
        [unchanged.startDate, unchanged.endDate, unchanged.sourceUpdatedAt],
        [null, endDate, observedAt],
      );

      const cleared = await publishAdminFestivalChange(tx, {
        actorLabel: "synthetic-review",
        change: { ...change, id: randomUUID(), field: "endDate", beforeValue: "2027-06-13" },
      });
      assert.deepEqual(cleared?.fields, ["endDate"]);
      const current = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.equal(current.endDate, null);
      assert.ok(current.sourceUpdatedAt > observedAt);
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("blank ticket links do not publish a change unless a known link was cleared", async () => {
  const slug = "synthetic-fest";
  const rollback = new Error("rollback blank ticket link fixture");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, recordState: "CURRENT" },
      });
      const observedAt = new Date("2026-01-01T10:00:00Z");
      await tx.festivalEdition.update({
        where: { id: edition.id },
        data: { ticketsUrl: null, sourceUpdatedAt: observedAt },
      });
      const change = {
        id: randomUUID(),
        resourceKey: slug,
        field: "ticketsUrl",
        beforeValue: null,
        afterValue: "  ",
        sourceEvidence: [],
        parserRunId: null,
      };
      assert.equal(
        await publishAdminFestivalChange(tx, { actorLabel: "synthetic-review", change }),
        null,
      );
      const unchanged = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.deepEqual([unchanged.ticketsUrl, unchanged.sourceUpdatedAt], [null, observedAt]);

      const ticketsUrl = "https://festival.example.test/tickets";
      await tx.festivalEdition.update({ where: { id: edition.id }, data: { ticketsUrl } });
      assert.equal(
        await publishAdminFestivalChange(tx, {
          actorLabel: "synthetic-review",
          change: {
            ...change,
            id: randomUUID(),
            beforeValue: ticketsUrl,
            afterValue: `  ${ticketsUrl}  `,
          },
        }),
        null,
      );
      const cleared = await publishAdminFestivalChange(tx, {
        actorLabel: "synthetic-review",
        change: { ...change, id: randomUUID(), beforeValue: ticketsUrl },
      });
      assert.deepEqual(cleared?.fields, ["ticketsUrl"]);
      const current = await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
      assert.equal(current.ticketsUrl, null);
      assert.ok(current.sourceUpdatedAt > observedAt);
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("a parser proposal compares festival facts using their canonical whitespace", async () => {
  const slug = "synthetic-fest";
  const rollback = new Error("rollback padded festival facts");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const edition = await tx.festivalEdition.findFirstOrThrow({
        where: { festival: { slug }, recordState: "CURRENT" },
      });
      const observedAt = new Date("2026-01-02T10:00:00Z");
      await tx.festival.update({ where: { slug }, data: { city: "  Synthetic Harbour  " } });
      await tx.festivalEdition.update({
        where: { id: edition.id },
        data: { sourceUpdatedAt: observedAt },
      });
      const run = await tx.adminParserRun.create({
        data: {
          festivalSlug: slug,
          sourceId: "https://festival.example.test/",
          adapter: "fixture",
          status: "SUCCEEDED",
          startedAt: observedAt,
          finishedAt: new Date("2026-01-02T10:01:00Z"),
          log: [],
        },
      });
      const change = {
        id: randomUUID(),
        resourceKey: slug,
        field: "city",
        beforeValue: "Synthetic Harbour",
        afterValue: "  Synthetic Harbour",
        sourceEvidence: {
          kind: "scoped-refresh",
          refreshId: randomUUID(),
          editionId: edition.id,
          editionYear: edition.year,
          evidence: [],
        },
        parserRunId: run.id,
      };
      const publish = (patch: Partial<typeof change>) =>
        publishAdminFestivalChange(tx, {
          actorLabel: "synthetic-review",
          change: { ...change, ...patch },
        });
      assert.equal(await publish({}), null);
      assert.deepEqual(
        (await tx.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } })).sourceUpdatedAt,
        observedAt,
      );
      await assert.rejects(
        publish({ beforeValue: "Old City", afterValue: " New City " }),
        /Stale city/,
      );
      const result = await publish({
        beforeValue: "  Synthetic Harbour",
        afterValue: " New City ",
      });
      assert.deepEqual(result?.fields, ["city"]);
      assert.equal((await tx.festival.findUniqueOrThrow({ where: { slug } })).city, "New City");
      throw rollback;
    }),
    (error) => error === rollback,
  );
});

test("scoped refresh previews show observed headliners, not carried-forward manual billing", async (t) => {
  const slug = "idays";
  const sourceUrl = "https://www.idays.it/line-up";
  const ticketsUrl = "https://www.idays.it/tickets";
  const actor = await db.user.create({
    data: { email: `preview-headliners-${suffix}@example.test` },
  });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug }, year: 2027, recordState: "CURRENT" },
  });
  const { decideChange, refreshFestival } = await import("../lib/admin-store.ts");
  const { db: applicationDb } = await import("../lib/db.ts");
  const { readSocialPreview } = await import("../lib/catalog/social-preview.ts");
  const getHeadliners = async () =>
    (await readSocialPreview("festivals", slug, "en", 2027))?.headliners;

  try {
    const unverified = "Unverified Manual Headliner";
    const manual = await db.adminChange.create({
      data: {
        resourceKind: "FESTIVAL",
        resourceKey: slug,
        field: "headliners",
        beforeValue: [],
        afterValue: [unverified],
        baseRevision: 0,
        sourceEvidence: [],
      },
    });
    await decideChange(manual.id, "approve", actor);
    assert.equal(await getHeadliners(), undefined);

    const previouslyVerified = "Earlier Verified Headliner";
    const prior = idaysResult(previouslyVerified);
    const attempt = await persist(prior);
    assert.ok(
      await publishIngestionResult(db, {
        attemptId: attempt.id,
        result: prior,
        sourceCommit: suffix,
      }),
    );
    assert.deepEqual(await getHeadliners(), [previouslyVerified]);

    await db.festivalSource.create({
      data: {
        festivalSlug: slug,
        festivalId: edition.festivalId,
        editionId: edition.id,
        editionYear: edition.year,
        url: sourceUrl,
        strategies: ["html_fallback"],
        parserKey: "html_fallback",
        enabled: true,
        refreshPolicy: "daily",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
      },
    });
    const documents = new Map([
      [
        sourceUrl,
        await readFile(new URL("./fixtures/idays/lineup-2027.html", import.meta.url), "utf8"),
      ],
      [
        ticketsUrl,
        await readFile(new URL("./fixtures/idays/tickets-2027.html", import.meta.url), "utf8"),
      ],
    ]);
    const fetchFixture = t.mock.method(globalThis, "fetch", async (url: string) => {
      const html = documents.get(url);
      assert.ok(html, `Unexpected fixture request: ${url}`);
      const response = new Response(html, { headers: { "content-type": "text/html" } });
      Object.defineProperty(response, "url", { value: url });
      return response;
    });
    const refresh = await refreshFestival(slug, actor, edition.year);
    assert.equal(fetchFixture.mock.callCount(), 2);
    const change = await db.adminChange.findFirstOrThrow({
      where: { parserRunId: refresh.id, field: "headliners", status: "PENDING" },
    });
    assert.ok(Array.isArray(change.afterValue) && change.afterValue.includes(unverified));
    await decideChange(change.id, "approve", actor);

    assert.deepEqual(
      (await getHeadliners())?.map((name) => name.toLowerCase()),
      [previouslyVerified.toLowerCase(), "blink-182"],
    );
  } finally {
    await applicationDb.$disconnect();
  }
});

test("an automatic lineup addition preserves comma billing as one canonical artist", async () => {
  const first = `Existing support ${suffix}`;
  const compound = `One Act, One Billing ${suffix}`;
  for (const name of [first, compound, ...compound.split(",").map((part) => part.trim())]) {
    createdArtists.push(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  }
  const previous = result(first);
  const previousAttempt = await persist(previous);
  await publishIngestionResult(db, {
    attemptId: previousAttempt.id,
    result: previous,
    sourceCommit: suffix,
  });

  const value = result(compound);
  const attempt = await persist(value);
  const publish = () =>
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix });
  const publication = await publish();
  assert.ok(publication);
  assert.equal((await publish())?.id, publication.id);
  const visible = (await readCatalog({ database: db })).festivals.find(
    (festival) => festival.slug === value.festivalSlug,
  )!;
  assert.deepEqual(visible.lineup.slice(-2), [first, compound]);
  assert.equal(
    await db.artist.count({
      where: { name: { in: compound.split(",").map((part) => part.trim()) } },
    }),
    0,
  );
});

test("a persisted automatic roster change without an artist value cannot publish", async () => {
  const value = result("Synthetic missing artist");
  delete value.changes[0].after;
  const attempt = await persist(value);
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Invalid automatic lineup addition/,
  );
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(
    await db.catalogPublication.count({ where: { sourceId: `ingestion:${candidate.id}` } }),
    0,
  );
});

test("automatic additions must appear in both observed rosters under the proposed billing", async () => {
  const artist = `Unobserved support ${suffix}`;
  createdArtists.push(artist.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  const fixture = result(artist);
  const wrongBilling = { ...fixture.candidate, lineup: [], headliners: [artist] };
  const otherArtist = { ...fixture.candidate, lineup: ["Different Artist"] };

  for (const [persisted, observed] of [
    [wrongBilling, fixture.candidate],
    [fixture.candidate, otherArtist],
    [otherArtist, otherArtist],
  ]) {
    const attempt = await persist({ ...fixture, candidate: persisted });
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: attempt.id,
        result: { ...fixture, candidate: observed },
        sourceCommit: suffix,
      }),
      /Lineup addition is missing from the observed billing/,
    );
    const candidate = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    assert.equal(candidate.reviewState, "PENDING");
    assert.equal(
      await db.catalogPublication.count({ where: { sourceId: `ingestion:${candidate.id}` } }),
      0,
    );
  }
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
});

test("a headliner addition requires an observed edition year, not a storage fallback", async () => {
  const artist = `Unverified edition headliner ${suffix}`;
  createdArtists.push(artist.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  const fixture = result(artist);
  const headlinerCandidate = {
    ...fixture.candidate,
    lineup: undefined,
    headliners: [artist],
    observedEditionYears: [],
  };
  const current = (await readCatalog({ database: db })).festivals.find(
    (festival) => festival.slug === fixture.festivalSlug,
  )!;
  const evaluated = evaluateCandidate(current, {
    ...headlinerCandidate,
    artistListMode: "additive",
  });
  assert.equal(
    evaluated.changes.some(({ kind }) => kind === "headliner_added"),
    true,
  );
  const value: IngestionResult = {
    ...fixture,
    candidate: headlinerCandidate,
    changes: [
      { kind: "headliner_added", field: "headliners", after: artist, reviewRequired: false },
    ],
  };
  const attempt = await persist(value);
  const stored = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
  });
  assert.equal(stored.sourceYear, 2027);
  await assert.rejects(
    publishIngestionResult(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Cannot publish a lineup without one verified edition year/,
  );
  assert.equal(evaluated.publishable, false);
  assert.ok(
    evaluated.reviewReasons.includes(
      "Lineup edition could not be verified against the catalogue year",
    ),
  );
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
  assert.equal(
    await db.catalogPublication.count({ where: { sourceId: `ingestion:${stored.id}` } }),
    0,
  );
});

for (const slug of ["reload-festival", "nummirock"]) {
  test(`${slug} first reviewed lineup does not enqueue a provider refresh`, async () => {
    const rollbackFixture = new Error("Discard the disposable fixture transaction");
    await assert.rejects(
      db.$transaction(async (tx) => {
        const festival = await tx.festival.create({
          data: {
            slug,
            name: "Synthetic announcement fixture",
            city: "Fixture City",
            country: "Germany",
            countryCode: "DE",
            officialUrl: "https://festival.example.test/",
            genres: [],
            editions: {
              create: {
                year: 2027,
                status: "TBA",
                ticketStatus: "UNKNOWN",
                completeness: "TBA",
                recordState: "CURRENT",
                sourceUpdatedAt: new Date(),
              },
            },
          },
          include: { editions: true },
        });
        const editionId = festival.editions[0].id;
        const artist = `Synthetic announcement act ${randomUUID()}`;
        const reviewedAt = new Date();
        const receipt = await publishAgentFestivalResolution(tx, {
          editionId,
          festivalSlug: slug,
          sourceId: `announcement-review-${randomUUID()}`,
          reason: "Synthetic authorized fixture review",
          facts: { status: "partial", headliners: [], lineup: [artist] },
          evidence: ["status", "lineup"].map((field) => ({
            field,
            url: festival.officialUrl,
            checkedAt: reviewedAt.toISOString(),
            contentHash: "a".repeat(64),
            excerpt: "Synthetic fixture",
          })),
          reviewedAt,
        });
        assert.ok(receipt?.lineupChanged);
        assert.equal(receipt.playlistRefreshRequested, false);
        assert.equal(await tx.lineupEntry.count({ where: { editionId, status: "ANNOUNCED" } }), 1);
        assert.equal(
          await tx.catalogPlaylistRefresh.count({ where: { publicationId: receipt.id } }),
          0,
        );
        throw rollbackFixture;
      }),
      (error) => error === rollbackFixture,
    );
  });
}

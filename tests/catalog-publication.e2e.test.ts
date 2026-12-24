import {
  announcementFilters,
  readEditionHistory,
  readPublicAnnouncements,
} from "../lib/catalog/public-history.ts";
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
  createReviewedLineupArtists,
  publishAdminFestivalChange,
} from "../lib/catalog/publication.ts";
import { catalogSeed } from "./support/catalog.ts";
import { publishStaged, stageCandidate } from "./support/staged-candidate.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/(?:test|integration)/i.test(new URL(databaseUrl).pathname))
  throw new Error("A test DATABASE_URL is required");
const db = createPrismaClient();
const execute = promisify(execFile);
const suffix = `${Date.now()}-${process.pid}`;
const createdArtists: string[] = [];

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

const publishedChanges = async (slug: string, take: number) =>
  (await readEditionHistory(db, slug, 2027, "https://festival.example.test/"))
    .slice(0, take)
    .map(({ changes }) => changes);

const persist = (value: IngestionResult, endedAt = new Date(value.fetchedAt)) =>
  stageCandidate(db, value, { endedAt, sourceCommit: suffix });

test.before(() => seedCatalog(db, catalogSeed));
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
    { ...value, festivalSlug: "other-fest" },
    { ...value, sourceUrl: "https://other.example.test/" },
    { ...value, candidate: { ...value.candidate, observedEditionYears: [2026] } },
  ];
  for (const variant of variants) {
    await assert.rejects(
      publishStaged(db, {
        attemptId: attempt.id,
        result: variant,
        sourceCommit: suffix,
      }),
      /does not match the persisted (candidate evidence|festival, source and edition)/,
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
      publishStaged(db, {
        attemptId: attempt.id,
        result: variant,
        sourceCommit: suffix,
      }),
      /does not match the persisted (candidate evidence|observation time)/,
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
      publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      /observation time is later than|does not match the persisted candidate evidence/,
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
      evidence: [
        {
          field: "ticketStatus",
          sourceUrl: fixture.sourceUrl,
          observedAt: fetchedAt,
          excerpt: "Synthetic ticket statement",
        },
      ],
    },
  };
  const attempt = await persist(value);
  await db.festivalEdition.update({
    where: { id: before.id },
    data: { sourceUpdatedAt: new Date(newerTime) },
  });
  try {
    const publication = await publishStaged(db, {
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
  const publication = await publishStaged(db, {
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
        id: publication.id,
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

  const repeated = await publishStaged(db, {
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
  const publication = await publishStaged(db, {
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
      await publishStaged(db, {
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
      publishStaged(db, { attemptId: attempt.id, result: facts, sourceCommit: suffix }),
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
    assert.deepEqual(await publishedChanges("synthetic-fest", 3), [
      { lineup: [{ field: "actsRemoved", acts: [names[0]] }] },
      undefined,
      { lineup: [{ field: "actsAdded", acts: [names[1], names[0]] }] },
    ]);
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

test("a reviewed headliner text keeps a comma inside one artist name", async () => {
  const roster = async () =>
    (
      await db.lineupEntry.findMany({
        where: {
          edition: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
          billing: "HEADLINER",
        },
        orderBy: { position: "asc" },
        include: { artist: true },
      })
    ).map(({ artist }) => artist.name);
  const compound = `Comma Act, Reviewed Billing ${suffix}`;
  for (const name of [compound, ...compound.split(",").map((part) => part.trim())])
    createdArtists.push(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
  const names = [...(await roster()), compound];
  await db.$transaction((tx) =>
    publishAdminFestivalChange(tx, {
      change: {
        id: randomUUID(),
        resourceKey: "synthetic-fest",
        field: "headliners",
        beforeValue: null,
        afterValue: `${names.join("\r\n")}\n\n`,
        sourceEvidence: null,
        parserRunId: null,
      },
      actorLabel: "test reviewer",
    }),
  );
  assert.deepEqual(await roster(), names);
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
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

test("automatic and reviewed line-ups give accented and non-Latin acts the same address", async () => {
  // A name with a digit has an ordinary address, so spell the unique suffix in Cyrillic.
  const word = suffix.replace(/\d/g, (digit) => "абвгдежзик"[Number(digit)]);
  const names = [
    `Latin ${suffix}`,
    `MØL ${suffix}`,
    `MÅL ${suffix}`,
    `Пример ${word}`,
    `見本 ${word}`,
  ];
  const publish = async (lineup: string[]) => {
    const value = result(names[0]);
    value.candidate.lineup = lineup;
    value.changes = lineup.map((after) => ({ ...value.changes[0], after }));
    const attempt = await persist(value);
    return publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix });
  };
  const older = await db.artist.create({
    data: {
      slug: `m-tley-act-${suffix}`,
      name: `Mötley Act ${suffix}`,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  createdArtists.push(older.slug);

  let reviewed: string[] = [];
  const rollback = new Error("rollback reviewed artists");
  await assert.rejects(
    db.$transaction(async (tx) => {
      const created = await createReviewedLineupArtists(tx, names, new Date().toISOString());
      reviewed = created.artists.map(({ slug }) => slug);
      throw rollback;
    }),
    rollback,
  );
  createdArtists.push(...reviewed);
  assert.ok(await publish(names));
  const published = await db.artist.findMany({ where: { slug: { in: reviewed } } });
  assert.deepEqual(
    reviewed.map((slug) => published.find((artist) => artist.slug === slug)?.name),
    names,
  );
  assert.deepEqual(reviewed.slice(0, 3), [`latin-${suffix}`, `mol-${suffix}`, `mal-${suffix}`]);
  for (const slug of reviewed.slice(3)) assert.match(slug, /^artist-[0-9a-f]{8}$/);

  for (const respelled of [`MÖTLEY-ACT ${suffix}`, `MOL ${suffix}`, `ПРИМЕР: ${word}`]) {
    await assert.rejects(publish([respelled]), /Artist slug collision/);
    assert.equal(await db.artist.count({ where: { name: respelled } }), 0);
  }
  assert.equal((await db.artist.findUnique({ where: { id: older.id } }))?.slug, older.slug);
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

  const publication = await publishStaged(db, {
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /does not match catalogue edition/,
  );
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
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
test("formatting variants reuse canonical IDs without renaming artists", async () => {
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
      await publishStaged(db, {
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    /Ambiguous artist identity/,
  );
  assert.deepEqual(await counts(), before);
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: { attemptId: attempt.id } }))
      .reviewState,
    "PENDING",
  );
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

test("every published change needs its own evidence, persisted with the candidate", async () => {
  const artist = `Evidence bound act ${suffix}`;
  const value = result(artist);
  const [evidence] = value.candidate.evidence;
  const publications = await db.catalogPublication.count();
  const jobs = await db.catalogPlaylistRefresh.count();
  for (const items of [[], [{ ...evidence, excerpt: " " }], [{ ...evidence, field: "status" }]]) {
    const unproved = {
      ...value,
      candidate: { ...value.candidate, evidence: items },
    } as IngestionResult;
    const attempt = await persist(unproved);
    await assert.rejects(
      publishStaged(db, { attemptId: attempt.id, result: unproved, sourceCommit: suffix }),
      /Published lineup has no official evidence/,
    );
  }
  for (const drift of [
    { excerpt: "Other text" },
    { sourceUrl: "https://festival.example.test/other" },
    { observedAt: new Date(Date.parse(value.fetchedAt) + 60_000) },
    { contentHash: "0".repeat(64) },
  ]) {
    const attempt = await persist(value);
    await db.ingestionEvidence.updateMany({
      where: { candidate: { attemptId: attempt.id } },
      data: drift,
    });
    await assert.rejects(
      publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
      /does not match the persisted candidate evidence/,
    );
  }
  assert.equal(await db.artist.count({ where: { name: artist } }), 0);
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
});

test("free admission needs a statement from the fetched page of one exact edition", async () => {
  const value = result("unused");
  value.candidate.ticketStatus = "free";
  value.candidate.evidence[0].field = "ticketStatus";
  delete value.candidate.lineup;
  value.changes = [
    { kind: "ticket_status_changed", field: "ticketStatus", after: "free", reviewRequired: false },
  ];
  const { candidate } = value;
  for (const [variant, finalUrl] of [
    [candidate, "https://festival.example.test/other"],
    [{ ...candidate, observedEditionYears: [] }, value.sourceUrl],
    [{ ...candidate, observedEditionYears: [2026] }, value.sourceUrl],
    [{ ...candidate, warnings: ["Ambiguous admission"] }, value.sourceUrl],
  ] as const) {
    const claim = { ...value, candidate: variant as IngestionResult["candidate"] };
    const attempt = await stageCandidate(db, claim, { finalUrl, sourceCommit: suffix });
    await assert.rejects(
      publishStaged(db, { attemptId: attempt.id, result: claim, sourceCommit: suffix }),
      /Free admission publication requires matching/,
    );
  }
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
    const pub = await publishStaged(db, {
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
        await publishStaged(db, {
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
      publishStaged(db, {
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

test("a day-ticket sale stays public only while a recent official check proves it", async () => {
  const { readGroupTripFestivals } = await import("../lib/group-trip-festivals.ts");
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const current = async () =>
    (await readCatalog({ database: db })).festivals.find((f) => f.slug === "synthetic-fest")!;
  const publicStates = async () => [
    (await current()).ticketStatus,
    (await readGroupTripFestivals(db, [edition.id])).get(edition.id)!.ticketStatus,
  ];
  const observe = async (ticketStatus: "sold_out" | "day_tickets_only") => {
    const { candidate } = result("unused");
    delete candidate.lineup;
    candidate.ticketStatus = "day_tickets_only";
    candidate.evidence = [
      {
        field: "ticketStatus",
        sourceUrl: candidate.sourceUrl,
        observedAt: candidate.fetchedAt,
        excerpt: "Synthetic Fest 2027: festival pass sold out | day tickets on sale",
      },
    ];
    const value = evaluateCandidate({ ...(await current()), ticketStatus }, candidate);
    return { value, attempt: await persist(value) };
  };
  try {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: "SOLD_OUT" },
    });
    const { value, attempt } = await observe("sold_out");
    assert.ok(
      await publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
    );
    assert.deepEqual(await publicStates(), ["day_tickets_only", "day_tickets_only"]);
    assert.deepEqual(await publishedChanges("synthetic-fest", 1), [
      { tickets: [{ field: "ticketStatus", before: "sold_out", after: "day_tickets_only" }] },
    ]);

    await db.ingestionEvidence.updateMany({
      where: { candidate: { attemptId: attempt.id } },
      data: { observedAt: new Date(Date.now() - 5 * 86_400_000) },
    });
    assert.deepEqual(await publicStates(), ["sold_out", "sold_out"]);
    const stored = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
    assert.equal(stored.ticketStatus, "DAY_TICKETS_ONLY");

    const unchanged = await observe("day_tickets_only");
    assert.deepEqual(unchanged.value.changes, []);
    assert.deepEqual(await publicStates(), ["day_tickets_only", "day_tickets_only"]);
  } finally {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { ticketStatus: edition.ticketStatus, sourceUpdatedAt: edition.sourceUpdatedAt },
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
      assert.deepEqual(await publishedChanges("synthetic-fest", 1), [
        { tickets: [{ field: "ticketStatus", before: previous, after: status }] },
      ]);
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

  const dated = (changes: IngestionResult["changes"]) => {
    const value = result("Unused", { changes });
    delete value.candidate.lineup;
    value.candidate.evidence = changes.map(({ field, after }) => ({
      field: field as "startDate" | "endDate",
      sourceUrl: value.sourceUrl,
      observedAt: value.fetchedAt,
      excerpt: after!,
    }));
    for (const { field, after } of changes) Object.assign(value.candidate, { [field]: after });
    return value;
  };
  for (const [after, reason] of [
    ["2027-02-29", /valid calendar dates/],
    ["2028-01-01", /match the edition year/],
    ["2027-01-01", /end date cannot precede/],
  ] as const) {
    const value = dated([
      { kind: "date_changed", field: "endDate", before: end, after, reviewRequired: false },
    ]);
    const attempt = await persist(value);
    const candidate = await db.ingestionCandidate.findUniqueOrThrow({
      where: { attemptId: attempt.id },
    });
    await assert.rejects(
      publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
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

  const value = dated([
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
  ]);
  const attempt = await persist(value);
  try {
    const publication = await publishStaged(db, {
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
        await publishStaged(db, {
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

test("social previews show every published date and only supported headliners", async () => {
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
  const { decideChange } = await import("../lib/admin-store.ts");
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
    const endDate = "2027-06-13";
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug }, year: 2027 },
      select: { id: true, festivalId: true },
    });
    assert.equal(await db.editionProvenance.count({ where: { editionId: edition.id } }), 0);
    assert.equal(
      await preview(),
      festivalPreviewDate(2027, "en", { startDate: "2027-06-10", endDate }),
    );
    const observed = result("Unused");
    const dated: IngestionResult = {
      ...observed,
      festivalSlug: slug,
      changes: [
        {
          kind: "date_changed",
          field: "startDate",
          before: "2027-06-10",
          after: "2027-06-09",
          reviewRequired: false,
        },
      ],
      candidate: {
        ...observed.candidate,
        festivalSlug: slug,
        startDate: "2027-06-09",
        lineup: undefined,
        evidence: [
          {
            field: "startDate",
            sourceUrl,
            observedAt: observed.fetchedAt,
            excerpt: "2027-06-09",
          },
        ],
      },
    };
    const datedAttempt = await persist(dated);
    await publishStaged(db, { attemptId: datedAttempt.id, result: dated, sourceCommit: suffix });
    assert.equal(
      await preview(),
      festivalPreviewDate(2027, "en", { startDate: "2027-06-09", endDate }),
    );
    // A manual refresh stores an exact edition-scoped proposal with its source evidence.
    const refreshed = await db.adminChange.create({
      data: {
        resourceKind: "FESTIVAL",
        resourceKey: slug,
        field: "startDate",
        beforeValue: "2027-06-09",
        afterValue: "2027-06-11",
        baseRevision: 0,
        sourceEvidence: {
          kind: "scoped-refresh",
          refreshId: run.id,
          editionId: edition.id,
          editionYear: 2027,
          evidence: [{ field: "startDate", sourceUrl }],
        },
        parserRunId: run.id,
      },
    });
    await decideChange(refreshed.id, "approve", actor);
    assert.equal(
      await preview(),
      festivalPreviewDate(2027, "en", { startDate: "2027-06-11", endDate }),
    );
    await approve(1, "2027-06-11", "2027-06-12");
    assert.equal(
      await preview(),
      festivalPreviewDate(2027, "en", { startDate: "2027-06-12", endDate }),
    );
    assert.deepEqual(await publishedChanges(slug, 3), [
      { dates: [{ field: "startDate", before: "2027-06-11", after: "2027-06-12" }] },
      { dates: [{ field: "startDate", before: "2027-06-09", after: "2027-06-11" }] },
      { dates: [{ field: "startDate", before: "2027-06-10", after: "2027-06-09" }] },
    ]);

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
      await publishStaged(db, {
        attemptId: attempt.id,
        result: value,
        sourceCommit: suffix,
      }),
    );
    assert.deepEqual(await headliners(), [verified]);

    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { startDate: null, endDate: null },
    });
    assert.equal(await preview(), festivalPreviewDate(2027, "en", null));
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
      assert.deepEqual([current.festival.latitude, current.festival.longitude], [null, null]);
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

test("scoped refresh previews show observed headliners, not carried-forward manual billing", async () => {
  const slug = `preview-billing-${suffix}`;
  const sourceUrl = "https://festival.example.test/";
  const festival = { ...catalogSeed.festivals[0], slug, headliners: [], lineup: [] };
  await seedCatalog(db, {
    ...catalogSeed,
    editions: [{ ...catalogSeed.editions[1], slug }],
    festivals: [festival],
  });
  const actor = await db.user.create({ data: { email: `${slug}@example.test` } });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug }, year: 2027, recordState: "CURRENT" },
  });
  const { decideChange } = await import("../lib/admin-store.ts");
  const { db: applicationDb } = await import("../lib/db.ts");
  const { readSocialPreview } = await import("../lib/catalog/social-preview.ts");
  const getHeadliners = async () =>
    (await readSocialPreview("festivals", slug, "en", 2027))?.headliners;

  try {
    const unverified = `Unverified Manual Headliner ${suffix}`;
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

    const verified = `Earlier Verified Headliner ${suffix}`;
    const prior = result(verified, { festivalSlug: slug });
    prior.candidate.festivalSlug = slug;
    prior.candidate.headliners = prior.candidate.lineup;
    delete prior.candidate.lineup;
    prior.candidate.evidence[0].field = "headliners";
    prior.changes = [
      { kind: "headliner_added", field: "headliners", after: verified, reviewRequired: false },
    ];
    const attempt = await persist(prior);
    assert.ok(
      await publishStaged(db, { attemptId: attempt.id, result: prior, sourceCommit: suffix }),
    );
    assert.deepEqual(await getHeadliners(), [verified]);

    const observed = `Observed Headliner ${suffix}`;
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
    const change = await db.adminChange.create({
      data: {
        resourceKind: "FESTIVAL",
        resourceKey: slug,
        field: "headliners",
        beforeValue: [unverified, verified],
        afterValue: [unverified, verified, observed],
        baseRevision: 1,
        sourceEvidence: {
          kind: "scoped-refresh",
          refreshId: run.id,
          editionId: edition.id,
          editionYear: 2027,
          evidence: [{ field: "headliners", sourceUrl }],
        },
        parserRunId: run.id,
      },
    });
    await decideChange(change.id, "approve", actor);
    assert.deepEqual(await getHeadliners(), [verified, observed]);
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
  await publishStaged(db, {
    attemptId: previousAttempt.id,
    result: previous,
    sourceCommit: suffix,
  });

  const value = result(compound);
  const attempt = await persist(value);
  const publish = () =>
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix });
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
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
      publishStaged(db, {
        attemptId: attempt.id,
        result: { ...fixture, candidate: observed },
        sourceCommit: suffix,
      }),
      /missing from the observed billing|does not match the persisted candidate/,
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
  const headlinerCandidate: IngestionResult["candidate"] = {
    ...fixture.candidate,
    lineup: undefined,
    headliners: [artist],
    evidence: [{ ...fixture.candidate.evidence[0], field: "headliners" }],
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
    publishStaged(db, { attemptId: attempt.id, result: value, sourceCommit: suffix }),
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

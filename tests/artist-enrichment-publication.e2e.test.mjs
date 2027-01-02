import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

const databaseUrl = process.env.ARTIST_ENRICHMENT_TEST_DATABASE_URL;
requireLocalDisposableDatabase(databaseUrl, "ARTIST_ENRICHMENT_TEST_DATABASE_URL");

const slugPrefix = "enrichment-test-";
async function removeFixtures(db) {
  await db.$executeRaw`DROP TRIGGER IF EXISTS enrichment_test_reject_receipt ON "OperationalState"`;
  await db.$executeRaw`DROP FUNCTION IF EXISTS enrichment_test_reject_receipt()`;
  await db.artist.deleteMany({ where: { slug: { startsWith: slugPrefix } } });
  // An empty state is a claim that was aborted before its first save. Keep every other state.
  await db.$executeRaw`DELETE FROM "OperationalState" WHERE key = 'artist-enrichment'
    AND (payload = '{}' OR payload->'enrichmentRun' IS NOT NULL
      OR payload->'result'->>'profiles' LIKE ${`{"${slugPrefix}%`})`;
}

test("disposable PostgreSQL: changed/unchanged, rollback, fencing, restart and review", async () => {
  const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
  const { publishArtistEnrichment } =
    await import("../lib/catalog/artist-enrichment-publication.ts");
  const db = createPrismaClient({ url: databaseUrl });
  const suffix = randomUUID();
  const slug = slugPrefix + suffix;
  const name = `Synthetic ${suffix}`;
  const id = randomUUID();
  const url = `https://musicbrainz.org/artist/${id}`;
  const checkedAt = "2026-10-01";
  const payload = {
    cache: {
      [slug]: {
        count: 1,
        artists: [
          {
            id,
            name,
            area: { name: "Synthetic origin" },
            tags: [{ name: "synthetic", count: 1 }],
          },
        ],
      },
    },
    result: {
      schemaVersion: 1,
      source: "musicbrainz",
      generatedAt: "2026-10-02T00:00:00.000Z",
      profiles: {
        [slug]: {
          identities: { musicbrainz: id, setlistFm: id },
          origin: "Synthetic origin",
          genres: ["synthetic"],
          links: [],
          provenance: ["identity", "origin", "genres"].map((field) => ({
            field,
            source: "musicbrainz",
            url,
            checkedAt,
          })),
        },
      },
      manualReview: [],
    },
    nextRunAt: "2099-01-01T00:00:00.000Z",
  };
  // Each publication stores a new check. The canonical values must stay the same.
  const canonicalArtist = async () => {
    const { enrichmentCheckedAt, enrichmentReason, updatedAt, ...canonical } =
      await db.artist.findUniqueOrThrow({
        where: { slug },
        include: { identities: true, provenance: true, links: true },
      });
    assert.ok(enrichmentCheckedAt && updatedAt);
    return { canonical, enrichmentReason };
  };
  let lease;
  try {
    await removeFixtures(db);
    // Test database must be dedicated: never replace another worker's state.
    assert.equal(
      await db.operationalState.count({ where: { key: "artist-enrichment" } }),
      0,
      "Use a fresh dedicated disposable database",
    );
    await db.artist.create({
      data: {
        slug,
        name,
        aliases: [],
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identityState: "UNRESOLVED",
      },
    });
    lease = await claimOperationalState(databaseOf(db), "artist-enrichment");
    await lease.save(payload);
    // Force a failure at the receipt write after all canonical writes. PostgreSQL
    // must roll back both artist rows and audit, leaving the result retryable.
    await db.$executeRawUnsafe(
      "CREATE FUNCTION enrichment_test_reject_receipt() RETURNS tri" +
        "gger LANGUAGE plpgsql AS $$\n      BEGIN IF NEW.key = 'artist" +
        "-enrichment' AND NEW.payload ? 'publication' THEN\n      RAIS" +
        "E EXCEPTION 'synthetic receipt failure'; END IF; RETURN NEW;" +
        " END $$",
    );
    await db.$executeRawUnsafe(`CREATE TRIGGER enrichment_test_reject_receipt BEFORE UPDATE ON "OperationalState"
      FOR EACH ROW EXECUTE FUNCTION enrichment_test_reject_receipt()`);
    const auditCount = await db.adminAuditEntry.count({
      where: { action: "ARTIST_ENRICHMENT_PUBLICATION" },
    });
    await assert.rejects(
      publishArtistEnrichment(databaseOf(db), lease),
      /synthetic receipt failure/,
    );
    assert.equal(await db.artistIdentity.count({ where: { artist: { slug } } }), 0);
    assert.equal(await db.artistProvenance.count({ where: { artist: { slug } } }), 0);
    assert.equal((await db.artist.findUniqueOrThrow({ where: { slug } })).origin, null);
    assert.equal(
      await db.adminAuditEntry.count({ where: { action: "ARTIST_ENRICHMENT_PUBLICATION" } }),
      auditCount,
    );
    await db.$executeRawUnsafe('DROP TRIGGER enrichment_test_reject_receipt ON "OperationalState"');
    await db.$executeRawUnsafe("DROP FUNCTION enrichment_test_reject_receipt()");
    // Crash after durable result, before publication; a separate Node process retries.
    await lease.release();
    execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `import { databaseOf } from "./lib/database.ts";
        import { createPrismaClient } from "./lib/prisma-client.mjs";
        import { claimOperationalState } from "./lib/catalog/operational-state.ts";
        import { publishArtistEnrichment } from "./lib/catalog/artist-enrichment-publication.ts";
        const db = createPrismaClient();
        const database = databaseOf(db);
        const lease = await claimOperationalState(database, "artist-enrichment");
        try { await publishArtistEnrichment(database, lease); }
        finally { await lease.release(); await db.$disconnect(); }`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, DATABASE_URL: databaseUrl },
        encoding: "utf8",
      },
    );
    assert.equal(
      (await db.operationalState.findUniqueOrThrow({ where: { key: "artist-enrichment" } })).payload
        .publication.changed,
      3,
    );
    const snapshot = await canonicalArtist();
    assert.equal(snapshot.canonical.identities.length, 1);
    assert.equal(snapshot.canonical.identityState, "UNRESOLVED");
    assert.equal(snapshot.enrichmentReason, null);
    lease = await claimOperationalState(databaseOf(db), "artist-enrichment");
    assert.equal((await publishArtistEnrichment(databaseOf(db), lease)).changed, 0);
    assert.deepEqual(await canonicalArtist(), snapshot);
    payload.result.generatedAt = "2026-10-03T00:00:00.000Z";
    payload.cache[slug].artists[0].area.name = "Changed provider origin";
    payload.result.profiles[slug].origin = "Changed provider origin";
    await lease.save(payload);
    const protectedResult = await publishArtistEnrichment(databaseOf(db), lease);
    assert.equal(protectedResult.changed, 0);
    assert.ok(
      protectedResult.reviews.some((r) => r.field === "origin" && r.reason === "protected_field"),
    );
    assert.deepEqual(await canonicalArtist(), snapshot);
    // Expired/reclaimed workers cannot acknowledge even an already published result.
    await db.operationalState.update({
      where: { key: lease.key },
      data: { leaseExpiresAt: new Date("2020-01-01") },
    });
    await assert.rejects(publishArtistEnrichment(databaseOf(db), lease), /lease lost/);
    const newLease = await claimOperationalState(databaseOf(db), "artist-enrichment");
    await assert.rejects(publishArtistEnrichment(databaseOf(db), lease), /lease lost/);
    lease = newLease;
    // A new result never overwrites existing values; ambiguity stays in durable review.
    payload.result.generatedAt = "2026-10-04T00:00:00.000Z";
    payload.cache[slug].artists.push({ id: randomUUID(), name });
    payload.cache[slug].count = 2;
    await lease.save(payload);
    const ambiguous = await publishArtistEnrichment(databaseOf(db), lease);
    assert.equal(ambiguous.changed, 0);
    assert.equal(ambiguous.reviews[0].reason, "multiple_exact_matches");
    assert.deepEqual(await canonicalArtist(), {
      ...snapshot,
      enrichmentReason: "multiple_exact_matches",
    });
    // Invalid top-level input produces no receipt and no writes.
    payload.result.schemaVersion = 2;
    await lease.save(payload);
    await assert.rejects(
      publishArtistEnrichment(databaseOf(db), lease),
      /invalid_persisted_evidence/,
    );
    assert.equal(
      (await db.operationalState.findUniqueOrThrow({ where: { key: lease.key } })).payload
        .publication,
      undefined,
    );
  } finally {
    await lease?.release();
    await removeFixtures(db);
    // Audit is append-only; this dedicated disposable database is destroyed by the test harness.
    await db.$disconnect();
  }
});

test("disposable PostgreSQL: hourly batches reach every artist once", async () => {
  const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
  const { runEnrichment } = await import("../scripts/enrich-artists.mjs");
  const db = createPrismaClient({ url: databaseUrl });
  const prefix = `${slugPrefix}${randomUUID()}-`;
  const slugs = Array.from({ length: 24 }, (_, i) => prefix + String(i).padStart(4, "0"));
  // Every answer has ten matches: one, two or none of them has the requested name.
  const search = (name) => ({
    count: 10,
    artists: Array.from({ length: 10 }, (_, i) => ({
      id: randomUUID(),
      name: i < (Number(name.slice(-4)) + 1) % 3 ? name : `${name} tribute ${i}`,
      area: { name: "Synthetic origin" },
      aliases: Array.from({ length: 5 }, (_, n) => ({ name: `Alias ${i} ${n}`, locale: null })),
      tags: Array.from({ length: 8 }, (_, n) => ({ name: `synthetic ${n}`, count: 8 - n })),
    })),
  });
  const requested = [];
  let hour = 0;
  // Each run claims the lease again, as the hourly job does.
  const run = async () => {
    const pauses = [];
    const before = requested.length;
    const store = await claimOperationalState(databaseOf(db), "artist-enrichment");
    try {
      const summary = await runEnrichment({
        database: databaseOf(db),
        store,
        maxArtists: 10,
        now: () => new Date(Date.UTC(2026, 11, 1, hour)),
        pause: async (ms) => pauses.push(ms),
        fetchSearch: async (name) => {
          requested.push(name);
          // The first artist fails in the first two runs.
          if (name === slugs[0] && hour < 2) throw new Error("synthetic transport failure");
          return name.startsWith(prefix) ? search(name) : { count: 0, artists: [] };
        },
      });
      const requests = requested.length - before;
      assert.ok(requests <= 10);
      assert.ok(pauses.length === Math.max(requests - 1, 0) && pauses.every((ms) => ms === 1100));
      return summary;
    } finally {
      await store.release();
      hour++;
    }
  };
  try {
    await removeFixtures(db);
    await db.artist.createMany({
      data: slugs.map((slug) => ({
        slug,
        name: slug,
        aliases: [],
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identityState: "UNRESOLVED",
      })),
    });
    let summary = await run();
    assert.equal(summary.failed, 1);
    while (summary.deferred || summary.failed) {
      assert.ok(hour < 20, "the runs come to an end");
      summary = await run();
    }
    const own = requested.filter((name) => name.startsWith(prefix));
    assert.deepEqual(own.slice().sort(), [slugs[0], ...slugs]);
    assert.equal(own.at(-1), slugs[0], "a failed artist waits behind the others");

    const checked = await db.artist.groupBy({
      by: ["enrichmentReason"],
      where: { slug: { in: slugs }, enrichmentCheckedAt: { not: null } },
      _count: true,
      orderBy: { enrichmentReason: "asc" },
    });
    assert.deepEqual(
      checked.map(({ enrichmentReason, _count }) => [enrichmentReason, _count]),
      [
        ["multiple_exact_matches", 8],
        ["no_exact_match", 8],
        [null, 8],
      ],
    );
    const { catalogue } = summary;
    assert.equal(catalogue.checked, catalogue.artists);
    assert.ok(catalogue.resolved >= 8 && catalogue.withGenres >= 8);
    assert.ok(catalogue.withOrigin >= 8);
    const artist = await db.artist.findUniqueOrThrow({
      where: { slug: slugs[3] },
      include: { identities: true, provenance: true },
    });
    assert.equal(artist.origin, "Synthetic origin");
    assert.equal(artist.genres.length, 5);
    assert.equal(artist.identities[0].provider, "musicbrainz");
    assert.deepEqual(artist.provenance.map(({ field }) => field).sort(), [
      "genres",
      "identity",
      "origin",
    ]);
    // Nothing is due any more.
    const total = requested.length;
    await run();
    assert.equal(requested.length, total);

    // Slow answers leave the rest of the run to the links and the media.
    await db.artist.updateMany({
      where: { slug: { in: slugs.slice(0, 9) } },
      data: { enrichmentCheckedAt: null },
    });
    const slow = await claimOperationalState(databaseOf(db), "artist-enrichment");
    let minutes = 0;
    const answers = await runEnrichment({
      database: databaseOf(db),
      store: slow,
      now: () => new Date(Date.UTC(2026, 10, 30, 0, minutes)),
      pause: async () => {},
      fetchSearch: async () => {
        minutes += 2;
        throw new Error("synthetic slow failure");
      },
    }).finally(() => slow.release());
    assert.equal(answers.failed, 3);
  } finally {
    await removeFixtures(db);
    await db.$disconnect();
  }
});

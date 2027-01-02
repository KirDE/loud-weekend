import type { Database } from "../lib/database.ts";
import { watchStatements } from "./support/shared-connection.ts";
import { createPrismaClient, databaseOf } from "./support/prisma-client.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
requireLocalDisposableDatabase(process.env.DATABASE_URL);
import { seedCatalog } from "./support/seed-catalog.ts";
import { logoFixture } from "./support/logo-fixtures.ts";
import { saveFestivalLogo } from "../lib/catalog/logo-assets.ts";
import { DatabaseCatalogRepository, readCatalog } from "../lib/catalog/repository.ts";
import { publicSeasonEditions } from "../lib/catalog/seasons.ts";
import { catalogSeed, festival } from "./support/catalog.ts";
import { createIngestionRun, recordIngestionCandidate } from "../lib/ingestion/repository.ts";
import { publishAdminFestivalChange } from "../lib/catalog/publication.ts";
import type { IngestionResult } from "../lib/ingestion/types.ts";
import { GET as readAnnouncementsFeed } from "../app/announcements/feed.xml/route.ts";
import sitemap from "../app/sitemap.ts";
import { readArtistPage } from "../lib/artist-page.ts";
import { readSocialPreview } from "../lib/catalog/social-preview.ts";
import { hasPreviewImage } from "../lib/social-preview.ts";
import { submitCorrection } from "../lib/correction-reports.ts";
import { importLineupDays } from "../lib/catalog/lineup-days-import.ts";
import { createPublication } from "../lib/catalog/publication-effects.ts";
import { readEditionHistory, readPublicAnnouncements } from "../lib/catalog/public-history.ts";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/(?:test|integration)/i.test(new URL(databaseUrl).pathname)) {
  throw new Error("A test or integration DATABASE_URL is required");
}

const db = createPrismaClient();
async function clearCatalog() {
  await db.festivalSource.deleteMany();
  await db.festival.deleteMany();
  await db.artist.deleteMany();
}

test.before(async () => {
  await clearCatalog();
  await seedCatalog(db, catalogSeed);
});
test.after(async () => {
  await clearCatalog();
  await db.$disconnect();
});

test("database repository preserves the public catalogue projection", async () => {
  const snapshot = await new DatabaseCatalogRepository(databaseOf(db)).read();
  assert.deepEqual(
    JSON.parse(JSON.stringify(snapshot.festivals)),
    JSON.parse(
      JSON.stringify(
        catalogSeed.festivals.map((f) => ({
          ...f,
          completeness: catalogSeed.editions.find(
            (e) => e.slug === f.slug && e.recordState === "current",
          )!.completeness,
          sourceDeprecated: false,
        })),
      ),
    ),
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(snapshot.artists)),
    JSON.parse(JSON.stringify(catalogSeed.artists)),
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(snapshot.playlists)),
    JSON.parse(JSON.stringify(catalogSeed.playlists)),
  );
  assert.equal(snapshot.editions.length, catalogSeed.editions.length);
  assert.equal(
    snapshot.editions.find(
      ({ slug, editionYear }) => slug === "synthetic-fest" && editionYear === 2026,
    )?.recordState,
    "archived",
  );
});

test("the catalogue marks a festival that has a stored logo", async () => {
  const read = async () => {
    const { festivals, editions } = await new DatabaseCatalogRepository(databaseOf(db)).read();
    return [...festivals, ...editions].map(({ hasLogo }) => hasLogo);
  };
  assert.deepEqual(await read(), [undefined, undefined, undefined]);
  const { bytes, mimeType, sha256 } = await logoFixture();
  await saveFestivalLogo(databaseOf(db), "synthetic-fest", bytes, mimeType);
  try {
    assert.deepEqual(await read(), [true, true, true]);
  } finally {
    await db.festivalLogo.deleteMany({ where: { assetHash: sha256 } });
    await db.assetBlob.delete({ where: { sha256 } });
  }
});

test("the sitemap has only public editions and seasons, and preview images exist as announced", async () => {
  const { id: festivalId } = await db.festival.findUniqueOrThrow({
    where: { slug: "synthetic-fest" },
  });
  const inserted: string[] = [];
  try {
    for (const year of [2028, 2029]) {
      const { id } = await db.festivalEdition.create({
        data: {
          festivalId,
          year,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "TRACKING",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
          ...(year === 2028 && {
            provenance: {
              create: {
                field: "edition",
                url: "https://festival.example.test/2028",
                note: "Synthetic reviewed edition evidence",
                checkedAt: new Date(),
              },
            },
          }),
        },
      });
      inserted.push(id);
    }
    const paths = new Set((await sitemap()).map(({ url }) => new URL(url).pathname));
    assert.ok(paths.has("/announcements/"));
    for (const year of [2026, 2027, 2028]) {
      assert.ok(paths.has(`/festivals/synthetic-fest/${year}/`));
      assert.ok(paths.has(`/editions/${year}/`));
    }
    assert.ok(!paths.has("/festivals/synthetic-fest/2029/"));
    assert.ok(!paths.has("/editions/2029/"));
    const { editions } = await readCatalog({ database: databaseOf(db) });
    for (const { slug, editionYear, recordState } of publicSeasonEditions(editions)) {
      const image = await readSocialPreview("festivals", slug, "en", editionYear);
      assert.equal(Boolean(image), hasPreviewImage(recordState), `${slug} ${editionYear}`);
    }
    assert.deepEqual(
      [...paths].filter((path) => /^\/(?:en|de|ru)\//.test(path)),
      [],
      "each page has one address",
    );
  } finally {
    await db.festivalEdition.deleteMany({ where: { id: { in: inserted } } });
  }
});

test("an act of finished editions keeps its page, but not its place in search and matching", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-06-12T22:00:00Z") });
  const slug = `finished-${randomUUID()}`;
  const act = (name: string, position: number, status: "ANNOUNCED" | "CANCELLED") => ({
    billing: "LINEUP" as const,
    position,
    status,
    artist: {
      create: {
        slug: name,
        name,
        identityState: "UNRESOLVED" as const,
        recentSetlists: [],
        freshness: {},
      },
    },
  });
  const sample = {
    billing: "HEADLINER" as const,
    position: 0,
    artist: { connect: { slug: "sample-artist" } },
  };
  const edition = {
    status: "CONFIRMED",
    ticketStatus: "UNKNOWN",
    recordState: "ARCHIVED",
    completeness: "COMPLETE",
    sourceUpdatedAt: new Date(),
  } as const;
  await db.festival.create({
    data: {
      slug,
      name: "Finished Fest",
      country: "Testland",
      countryCode: "DE",
      officialUrl: festival.officialUrl,
      genres: [],
      editions: {
        create: [
          {
            ...edition,
            year: 2026,
            snapshotAt: new Date("2026-10-01T00:00:00Z"),
            lineup: {
              create: [
                act("past-act", 0, "ANNOUNCED"),
                act("cancelled-act", 1, "CANCELLED"),
                sample,
              ],
            },
          },
          // Without a snapshot, an archived edition has no public page.
          { ...edition, year: 2025, lineup: { create: [act("unpublished-act", 0, "ANNOUNCED")] } },
        ],
      },
    },
  });
  const moved = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: `finished:${randomUUID()}`,
      festivalSlug: slug,
      editionYear: 2026,
      actorLabel: "fixture",
      fields: ["city"],
      evidence: {},
      createdAt: new Date("2026-10-01T00:00:00Z"),
    },
  });
  const hiddenActs = ["cancelled-act", "unpublished-act"];
  const yearsOf = (list: readonly { editionYear?: number }[]) => list.map((e) => e.editionYear);
  const years = async (artist: string) => {
    const page = await readArtistPage(artist);
    return page && [yearsOf(page.appearances), yearsOf(page.pastAppearances)];
  };
  const correct = (artist: string) =>
    submitCorrection(
      databaseOf(db),
      {
        target: "artist",
        slug: artist,
        kind: "IDENTITY",
        sourceUrl: festival.officialUrl,
        notes: "",
        website: "",
      },
      "past-act-test",
    );
  try {
    assert.deepEqual(await years("past-act"), [[], [2026]]);
    assert.deepEqual(await years("sample-artist"), [[2027], [2026]]);
    // An artist can have the address "constructor", which is also a property of every plain object.
    assert.equal("constructor" in (await readCatalog()).pastAppearances, false);

    const urls = new Map((await sitemap()).map((entry) => [new URL(entry.url).pathname, entry]));
    assert.equal(urls.get("/artists/past-act/")!.lastModified, moved.createdAt.toISOString());
    assert.ok(urls.has("/artists/sample-artist/"));
    assert.ok(await readSocialPreview("artists", "past-act", "en"));
    assert.equal(await correct("past-act"), "accepted");

    for (const hidden of hiddenActs) {
      assert.equal(await readArtistPage(hidden), null);
      assert.ok(!urls.has(`/artists/${hidden}/`));
      assert.equal(await readSocialPreview("artists", hidden, "en"), null);
    }
    assert.equal(await correct("unpublished-act"), "missing");

    const { artists, discoveryLineups } = await readCatalog({ database: databaseOf(db) });
    assert.deepEqual(
      artists.map((artist) => artist.slug),
      ["sample-artist"],
    );
    assert.deepEqual(discoveryLineups.artistNamesBySlug, { "sample-artist": "Sample Artist" });

    // The day after the last day of the current edition.
    t.mock.timers.setTime(Date.parse("2027-06-13T00:00:00Z"));
    assert.deepEqual(await years("sample-artist"), [[], [2027, 2026]]);
  } finally {
    await db.correctionReport.deleteMany({ where: { reporterHash: "past-act-test" } });
    await db.festival.delete({ where: { slug } });
    await db.artist.deleteMany({ where: { slug: { in: ["past-act", ...hiddenActs] } } });
  }
});

test("a cancelled act keeps its appearance with a mark and leaves the preview image", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-06-12T22:00:00Z") });
  const slug = "synthetic-fest";
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { year: 2027, festival: { slug } },
  });
  const act = await db.artist.findUniqueOrThrow({ where: { slug: "sample-artist" } });
  const review = { url: festival.officialUrl, note: "", checkedAt: new Date() };
  const provenance = await db.editionProvenance.create({
    data: { ...review, editionId: edition.id, field: "headliners" },
  });
  const namesake = await db.artist.create({
    data: {
      slug: "playing-namesake",
      name: act.name,
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
      appearances: { create: { editionId: edition.id, billing: "HEADLINER", position: 1 } },
    },
  });
  const headliners = async () =>
    (await readSocialPreview("festivals", slug, "en", 2027))?.headliners;
  const key = { editionId: edition.id, artistId: act.id };
  try {
    assert.deepEqual(await headliners(), [act.name, act.name]);
    const { festivals } = await readCatalog({ database: databaseOf(db) });
    assert.deepEqual(festivals.find((item) => item.slug === slug)!.namesakes, {
      [act.name]: [act.slug, namesake.slug],
    });
    await db.editionLineupDayAllocation.create({
      data: {
        ...key,
        dates: [],
        status: "CANCELLED",
        startDate: edition.startDate!,
        endDate: edition.endDate!,
        sourceUrl: festival.officialUrl,
        observedAt: new Date(),
      },
    });
    assert.deepEqual(await headliners(), [act.name]);
    const { appearances } = (await readArtistPage(act.slug))!;
    assert.deepEqual(
      appearances.map(({ cancelled }) => cancelled),
      [true],
    );
    assert.ok(!("lineupDays" in appearances[0]));
    assert.equal((await readArtistPage(namesake.slug))!.appearances[0].cancelled, false);
    t.mock.timers.setTime(Date.parse("2027-06-13T00:00:00Z"));
    assert.equal((await readArtistPage(act.slug))!.pastAppearances[0].cancelled, true);

    // A review for other edition dates no longer applies.
    await db.editionLineupDayAllocation.update({
      where: { editionId_artistId: key },
      data: { endDate: new Date("2027-06-13T00:00:00Z") },
    });
    assert.deepEqual(await headliners(), [act.name, act.name]);
    assert.equal((await readArtistPage(act.slug))!.pastAppearances[0].cancelled, false);
  } finally {
    await db.editionLineupDayAllocation.deleteMany({ where: key });
    await db.editionProvenance.delete({ where: { id: provenance.id } });
    await db.lineupEntry.deleteMany({ where: { artistId: namesake.id } });
    await db.artist.delete({ where: { id: namesake.id } });
  }
});

test("the announcements feed lists only changes of public festival editions", async () => {
  const festivalSlug = "synthetic-fest";
  const { id: festivalId } = await db.festival.findUniqueOrThrow({ where: { slug: festivalSlug } });
  const tracked = await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2030,
      status: "TBA",
      ticketStatus: "UNKNOWN",
      recordState: "TRACKING",
      completeness: "TBA",
      sourceUpdatedAt: new Date(),
    },
  });
  try {
    const publish = (editionYear: number, field: string) =>
      db.catalogPublication.create({
        data: {
          source: "ADMIN",
          sourceId: `feed:${randomUUID()}`,
          festivalSlug,
          editionYear,
          actorLabel: "private fixture editor",
          fields: [field],
          evidence: { notes: "private fixture notes" },
        },
      });
    const shown = await publish(2026, "dateLabel");
    const hidden = [await publish(2030, "dateLabel"), await publish(2026, "city")];
    const response = await readAnnouncementsFeed(
      new Request("https://loudweekend.eu/announcements/feed.xml"),
    );
    const feed = await response.text();
    assert.ok(feed.includes(`:publication:${shown.id}</id>`));
    assert.ok(feed.includes(`<updated>${shown.createdAt.toISOString()}</updated>`));
    for (const { id } of hidden) assert.ok(!feed.includes(id));
    assert.doesNotMatch(feed, /private fixture/);
  } finally {
    await db.festivalEdition.delete({ where: { id: tracked.id } });
  }
});

test("database reads fail closed without a file fallback", async () => {
  const failure = new Error("catalogue database unavailable");
  const failingDatabase = {
    transaction: async () => {
      throw failure;
    },
  } as unknown as Database;
  await assert.rejects(
    readCatalog({ database: failingDatabase }),
    /catalogue database unavailable/,
  );
});

test("database reads do not retain a process-lifetime catalogue snapshot", async () => {
  const before = await readCatalog({ database: databaseOf(db) });
  const originalName = before.festivals[0].name;
  const changedName = `${originalName} fresh-read-check`;
  await db.festival.update({
    where: { slug: before.festivals[0].slug },
    data: { name: changedName },
  });
  try {
    const after = await readCatalog({ database: databaseOf(db) });
    assert.equal(after.festivals[0].name, changedName);
  } finally {
    await db.festival.update({
      where: { slug: before.festivals[0].slug },
      data: { name: originalName },
    });
  }
});

test("a catalogue read loads full artist rows once, not again for every lineup entry", async () => {
  const client = createPrismaClient();
  const queries: string[] = [];
  watchStatements(client, (text) => {
    queries.push(text);
    return () => {};
  });
  try {
    const { festivals } = await readCatalog({ database: databaseOf(client) });
    assert.deepEqual(festivals[0].headliners, festival.headliners);
    assert.equal(queries.filter((query) => query.includes('"biography"')).length, 1);
  } finally {
    await client.$disconnect();
  }
});

test("a catalogue read does not start queries in parallel in its transaction", async () => {
  const client = createPrismaClient();
  let running = 0;
  let mostRunning = 0;
  watchStatements(client, () => {
    running += 1;
    mostRunning = Math.max(mostRunning, running);
    return () => (running -= 1);
  });
  await readCatalog({ database: databaseOf(client), includeFreshness: true });
  await client.$disconnect();
  assert.equal(mostRunning, 1);
});

test("reviewed lineup days are edition-bound, audited, and independent of stage schedules", async () => {
  const slug = `lineup-days-${randomUUID()}`;
  await db.festival.update({ where: { slug: "synthetic-fest" }, data: { slug } });
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { year: 2027, festival: { slug } },
  });
  const artist = await db.artist.findUniqueOrThrow({ where: { slug: "sample-artist" } });
  const spare = await db.artist.create({
    data: {
      name: "Unassigned act",
      slug: "unassigned-act",
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
    },
  });
  const auditScope = { action: "lineup_day_allocation.publish", target: edition.id };
  const receiptScope = {
    festivalSlug: slug,
    editionYear: 2027,
    fields: { equals: ["lineupDays"] },
  };
  const day = (date: string) => new Date(date + "T00:00:00Z");
  const input = {
    festivalSlug: slug,
    editionYear: 2027,
    startDate: "2027-07-31",
    endDate: "2027-08-02",
    sourceUrl: "https://festival.example.test/2027/lineup-by-day",
    observedAt: "2026-10-01T00:30:00+02:00",
    entries: [{ artistSlug: artist.slug, dates: ["2027-07-31"], status: "announced" }],
  };
  const read = async () =>
    (await readCatalog({ database: databaseOf(db), includeFreshness: true })).festivals[0];
  try {
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: {
        startDate: day(input.startDate),
        endDate: day(input.endDate),
      },
    });
    await db.lineupEntry.create({
      data: {
        editionId: edition.id,
        artistId: spare.id,
        billing: "LINEUP",
        position: 0,
      },
    });
    assert.equal((await read()).lineupDays, undefined);
    assert.deepEqual(await importLineupDays(databaseOf(db), input), {
      checkOnly: true,
      changed: 1,
    });
    assert.equal(await db.adminAuditEntry.count({ where: auditScope }), 0);
    assert.equal(await db.catalogPublication.count({ where: receiptScope }), 0);
    assert.equal(
      await db.editionLineupDayAllocation.count({ where: { editionId: edition.id } }),
      0,
    );
    await assert.rejects(
      importLineupDays(databaseOf(db), { ...input, editionYear: 2026 }, false),
      /match the selected edition/,
    );
    await assert.rejects(
      importLineupDays(
        databaseOf(db),
        { ...input, sourceUrl: "https://other.example.test/lineup" },
        false,
      ),
      /official origin/,
    );
    await assert.rejects(
      importLineupDays(
        databaseOf(db),
        { ...input, sourceUrl: input.sourceUrl + "?private=1" },
        false,
      ),
      /public HTTPS source/,
    );
    await assert.rejects(
      importLineupDays(
        databaseOf(db),
        {
          ...input,
          entries: [
            {
              ...input.entries[0],
              dates: ["2027-08-03"],
            },
          ],
        },
        false,
      ),
      /within the selected edition/,
    );
    await assert.rejects(
      importLineupDays(
        databaseOf(db),
        {
          ...input,
          entries: [
            ...input.entries,
            { artistSlug: "other-edition-act", dates: [], status: "announced" },
          ],
        },
        false,
      ),
      /distinct artist/,
    );
    assert.equal(await db.adminAuditEntry.count({ where: auditScope }), 0);
    assert.equal(await db.catalogPublication.count({ where: receiptScope }), 0);
    assert.equal(
      await db.editionLineupDayAllocation.count({ where: { editionId: edition.id } }),
      0,
    );

    const results = await Promise.allSettled([
      importLineupDays(databaseOf(db), input, false),
      importLineupDays(databaseOf(db), input, false),
    ]);
    assert.ok(
      results.some((result) => result.status === "fulfilled" && result.value.changed === 1),
    );
    assert.deepEqual(await importLineupDays(databaseOf(db), input, false), {
      checkOnly: false,
      changed: 0,
    });
    assert.equal(await db.adminAuditEntry.count({ where: auditScope }), 1);
    const receipt = await db.catalogPublication.findFirstOrThrow({ where: receiptScope });
    assert.equal(await db.catalogPublication.count({ where: receiptScope }), 1);
    assert.equal(receipt.lineupChanged, false);
    assert.equal((await read()).freshness?.lastPublishedAt, receipt.createdAt.toISOString());
    const officialUrl = "https://festival.example.test/";
    const history = (year = 2027) => readEditionHistory(databaseOf(db), slug, year, officialUrl);
    const expectedHistory = [
      {
        publishedAt: receipt.createdAt.toISOString(),
        categories: ["lineup"],
        changes: { lineup: [{ field: "lineupDays", acts: [artist.name] }] },
        sourceUrl: input.sourceUrl,
      },
    ];
    assert.deepEqual(await history(), expectedHistory);
    assert.deepEqual(await history(2026), []);
    const artistAnnouncements = async (artistSlug: string) => {
      const { entries } = await readPublicAnnouncements(databaseOf(db), {
        artist: artistSlug,
        country: "",
        days: null,
        page: 1,
      });
      return entries.filter((entry) => entry.slug === slug);
    };
    assert.deepEqual(
      (await artistAnnouncements(artist.slug)).map(({ year, categories }) => ({
        year,
        categories,
      })),
      [{ year: 2027, categories: ["lineup"] }],
    );
    assert.deepEqual(await artistAnnouncements(spare.slug), []);

    const reobservation = { ...input, observedAt: "2026-10-01T12:00:00Z" };
    assert.deepEqual(await importLineupDays(databaseOf(db), reobservation), {
      checkOnly: true,
      changed: 0,
    });
    assert.deepEqual(await importLineupDays(databaseOf(db), reobservation, false), {
      checkOnly: false,
      changed: 0,
    });
    assert.equal(await db.catalogPublication.count({ where: receiptScope }), 1);
    assert.equal(await db.adminAuditEntry.count({ where: auditScope }), 1);
    assert.deepEqual(await history(), expectedHistory);
    assert.equal((await read()).freshness?.lastPublishedAt, receipt.createdAt.toISOString());
    assert.equal(
      (await read()).lineupDays?.find((row) => row.artistSlug === artist.slug)?.observedAt,
      "2026-10-01T12:00:00.000Z",
    );
    assert.equal((await read()).timetable, undefined);
    await db.lineupEntry.update({
      where: { editionId_artistId: { editionId: edition.id, artistId: artist.id } },
      data: { status: "CANCELLED" },
    });
    const playlist = await db.festivalPlaylist.create({
      data: {
        editionId: edition.id,
        provider: "spotify",
        url: "https://open.spotify.com/playlist/3234567890123456789012",
      },
    });
    try {
      const { playlists } = await readCatalog({ database: databaseOf(db) });
      assert.equal(playlists[slug].artists, 1);
    } finally {
      await db.festivalPlaylist.delete({ where: { id: playlist.id } });
    }
    const afterCancellation = await read();
    assert.ok(
      ![...afterCancellation.headliners, ...afterCancellation.lineup].includes(artist.name),
    );
    const cancelled = afterCancellation.lineupDays?.find((row) => row.artistSlug === artist.slug);
    assert.equal(cancelled?.cancelled, true);
    assert.deepEqual(cancelled?.dates, ["2027-07-31"]);
    assert.equal(cancelled?.sourceUrl, input.sourceUrl);
    assert.deepEqual(
      (await read()).lineupDays?.find((row) => row.artistSlug === spare.slug)?.dates,
      [],
    );
    const revision = {
      ...input,
      entries: [{ artistSlug: artist.slug, dates: ["2027-08-01"], status: "cancelled" }],
      observedAt: "2026-10-02T12:00:00Z",
    };
    await assert.rejects(
      importLineupDays(databaseOf(db), { ...revision, observedAt: "2026-10-01T06:00:00Z" }, false),
      /newer official observation/,
    );
    assert.equal((await importLineupDays(databaseOf(db), revision, false)).changed, 1);
    assert.equal(await db.catalogPublication.count({ where: receiptScope }), 2);
    assert.equal((await artistAnnouncements(artist.slug)).length, 2);
    assert.deepEqual(await artistAnnouncements(spare.slug), []);
    const readback = (await read()).lineupDays?.find((row) => row.artistSlug === artist.slug);
    assert.deepEqual(readback, {
      artist: artist.name,
      artistSlug: artist.slug,
      dates: ["2027-08-01"],
      cancelled: true,
      sourceUrl: input.sourceUrl,
      observedAt: revision.observedAt.replace("Z", ".000Z"),
    });
    await assert.rejects(
      importLineupDays(
        databaseOf(db),
        {
          ...input,
          observedAt: "2026-10-03T10:00:00Z",
        },
        false,
      ),
      /requires an announced roster entry/,
    );
    const removed = await db.lineupEntry.delete({
      where: { editionId_artistId: { editionId: edition.id, artistId: artist.id } },
    });
    try {
      const afterRemoval = await read();
      assert.deepEqual(
        afterRemoval.lineupDays?.find((row) => row.artistSlug === artist.slug),
        readback,
      );
      assert.ok(![...afterRemoval.headliners, ...afterRemoval.lineup].includes(artist.name));
      const rejectedReannouncement = {
        ...input,
        entries: [
          { artistSlug: spare.slug, dates: ["2027-08-02"], status: "announced" },
          { artistSlug: artist.slug, dates: ["2027-08-02"], status: "announced" },
        ],
        observedAt: "2026-10-03T10:00:00Z",
      };
      for (const checkOnly of [true, false]) {
        await assert.rejects(
          importLineupDays(databaseOf(db), rejectedReannouncement, checkOnly),
          /requires an announced roster entry/,
        );
      }
      assert.equal(await db.catalogPublication.count({ where: receiptScope }), 2);
      assert.equal(await db.adminAuditEntry.count({ where: auditScope }), 2);
      const afterRejection = (await read()).lineupDays;
      assert.deepEqual(
        afterRejection?.find((row) => row.artistSlug === artist.slug),
        readback,
      );
      assert.deepEqual(afterRejection?.find((row) => row.artistSlug === spare.slug)?.dates, []);
      const corrected = {
        ...input,
        entries: [{ artistSlug: artist.slug, dates: ["2027-08-02"], status: "cancelled" }],
        observedAt: "2026-10-03T12:00:00Z",
      };
      assert.equal((await importLineupDays(databaseOf(db), corrected, false)).changed, 1);
      const afterCorrection = await read();
      assert.deepEqual(
        afterCorrection.lineupDays?.find((row) => row.artistSlug === artist.slug)?.dates,
        ["2027-08-02"],
      );
      assert.ok(![...afterCorrection.headliners, ...afterCorrection.lineup].includes(artist.name));
    } finally {
      await db.lineupEntry.create({ data: removed });
    }
    const audit = await db.adminAuditEntry.findFirstOrThrow({
      where: { ...auditScope, beforeValue: { path: ["status"], equals: "ANNOUNCED" } },
    });
    assert.deepEqual((audit.beforeValue as { dates: string[] }).dates, ["2027-07-31"]);
    assert.deepEqual((audit.afterValue as { dates: string[] }).dates, ["2027-08-01"]);
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: { startDate: day("2027-08-01") },
    });
    assert.equal((await read()).lineupDays, undefined);
  } finally {
    await db.festival.update({ where: { slug }, data: { slug: "synthetic-fest" } });
    await db.lineupEntry.update({
      where: { editionId_artistId: { editionId: edition.id, artistId: artist.id } },
      data: { status: "ANNOUNCED" },
    });
    await db.editionLineupDayAllocation.deleteMany({ where: { editionId: edition.id } });
    await db.lineupEntry.deleteMany({ where: { artistId: spare.id } });
    await db.artist.delete({ where: { id: spare.id } });
    await db.festivalEdition.update({
      where: { id: edition.id },
      data: {
        startDate: edition.startDate,
        endDate: edition.endDate,
      },
    });
  }
});

test("public data quality does not count schedule rows with only fallback evidence", async () => {
  const edition = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, recordState: "CURRENT" },
  });
  const base = {
    editionId: edition.id,
    date: new Date("2027-06-11"),
    stage: "Fixture stage",
    start: "20:45",
    timeZone: "Europe/Berlin",
    sourceUrl: "https://festival.example.test/private-schedule-fixture",
    observedAt: new Date("2026-11-21T09:00:00Z"),
  };
  await db.timetablePerformance.createMany({
    data: [
      {
        ...base,
        artistName: "All evidence missing",
        sourceUrl: null,
        observedAt: null,
        timeZone: null,
      },
      { ...base, artistName: "Missing schedule source", sourceUrl: null },
      { ...base, artistName: "Missing schedule observation", observedAt: null },
      { ...base, artistName: "Missing schedule time zone", timeZone: null },
    ],
  });
  try {
    const qualityRead = () =>
      readCatalog({
        database: databaseOf(db),
        includeFreshness: true,
        requireTimetableEvidence: true,
      });
    assert.equal(
      (await readCatalog({ database: databaseOf(db) })).festivals[0].timetable?.length,
      4,
    );
    const { summarizeDataQuality } = await import("../lib/catalog/data-quality.ts");
    assert.equal(summarizeDataQuality(await qualityRead()).timetable, 0);
    await db.timetablePerformance.create({ data: { ...base, artistName: "Verified fixture" } });
    const summary = summarizeDataQuality(await qualityRead());
    assert.equal(summary.timetable, 1);
    assert.doesNotMatch(JSON.stringify(summary), /private-schedule-fixture|Verified fixture/);
  } finally {
    await db.timetablePerformance.deleteMany({ where: { editionId: edition.id } });
  }
});

test("cancelled artists do not count as announced in the public catalogue", async () => {
  const entry = await db.lineupEntry.findFirstOrThrow({
    where: { edition: { recordState: "CURRENT", festival: { slug: "synthetic-fest" } } },
  });
  const playlist = await db.festivalPlaylist.create({
    data: {
      editionId: entry.editionId,
      provider: "spotify",
      url: "https://open.spotify.com/playlist/3234567890123456789012",
    },
  });
  await db.lineupEntry.update({ where: { id: entry.id }, data: { status: "CANCELLED" } });
  try {
    const snapshot = await readCatalog({ database: databaseOf(db) });
    assert.deepEqual(snapshot.festivals[0].headliners, []);
    assert.deepEqual(
      snapshot.editions.find(({ recordState }) => recordState === "current")?.headliners,
      [],
    );
    assert.deepEqual(snapshot.discoveryLineups.artistSlugsByFestival["synthetic-fest"], []);
    assert.deepEqual(snapshot.artists, []);
    assert.equal(snapshot.playlists["synthetic-fest"].artists, 0);
  } finally {
    await db.festivalPlaylist.delete({ where: { id: playlist.id } });
    await db.lineupEntry.update({ where: { id: entry.id }, data: { status: "ANNOUNCED" } });
  }
});

test("provider playlist coverage reads the current edition and independent measured timestamps", async () => {
  const current = await db.festivalEdition.findFirstOrThrow({ where: { recordState: "CURRENT" } });
  const archived = await db.festivalEdition.findFirstOrThrow({
    where: { recordState: "ARCHIVED" },
  });
  const spotifyUrl = "https://open.spotify.com/playlist/1234567890123456789012";
  const youtubeUrl = "https://music.youtube.com/playlist?list=Synthetic01";
  const firstSync = new Date("2026-11-18T14:00:00.000Z");
  const secondSync = new Date("2026-11-20T12:00:00.000Z");
  const get = async () =>
    (await readCatalog({ database: databaseOf(db) })).playlists["synthetic-fest"];
  await db.festivalPlaylist.createMany({
    data: [
      {
        editionId: archived.id,
        provider: "spotify",
        url: spotifyUrl,
        artistCount: 999,
        trackCount: 1999,
        syncedAt: secondSync,
      },
      {
        editionId: current.id,
        provider: "youtube_music",
        url: youtubeUrl,
        artistCount: 8,
        trackCount: 14,
        syncedAt: firstSync,
      },
    ],
  });
  let playlist = await get();
  assert.equal(playlist.spotifyUrl, undefined);
  assert.equal(playlist.youtubeMusicUrl, youtubeUrl);
  assert.deepEqual(playlist.coverage?.youtubeMusic, {
    reportedArtists: 8,
    tracks: 14,
    recordedAt: firstSync.toISOString(),
  });

  const currentSpotifyUrl = "https://open.spotify.com/playlist/2234567890123456789012";
  const currentSpotify = await db.festivalPlaylist.create({
    data: {
      editionId: current.id,
      provider: "spotify",
      url: currentSpotifyUrl,
      artistCount: 110,
      trackCount: 220,
      syncedAt: secondSync,
    },
  });
  const reviewedUrl = "https://music.youtube.com/playlist?list=Reviewed01";
  await db.festivalPlaylistLink.create({
    data: { editionId: archived.id, provider: "youtube_music", url: reviewedUrl },
  });
  const { editionPlaylists, playlists, editions } = await readCatalog({ database: databaseOf(db) });
  assert.deepEqual(
    Object.entries(editionPlaylists).map(([key, value]) => [
      key,
      value.spotifyUrl,
      value.youtubeMusicUrl,
    ]),
    [
      ["synthetic-fest:2026", spotifyUrl, undefined],
      ["synthetic-fest:2027", currentSpotifyUrl, youtubeUrl],
    ],
  );
  assert.deepEqual(playlists, { "synthetic-fest": editionPlaylists["synthetic-fest:2027"] });
  assert.deepEqual(
    editions.map((edition) => [edition.editionYear, edition.reviewedPlaylistLinks?.youtube_music]),
    [
      [2026, reviewedUrl],
      [2027, undefined],
    ],
  );
  playlist = await get();
  assert.equal(playlist.spotifyUrl, currentSpotifyUrl);
  // The legacy Spotify count includes artists with no usable tracks.
  assert.equal(playlist.coverage?.spotify, undefined);
  await db.festivalPlaylist.update({
    where: { id: currentSpotify.id },
    data: {
      coverageEvidence: {
        recordedAt: secondSync.toISOString(),
        matchedArtists: 100,
        eligibleArtists: 110,
      },
    },
  });
  playlist = await get();
  assert.deepEqual(playlist.coverage?.spotify?.verified, {
    matchedArtists: 100,
    eligibleArtists: 110,
  });
  await db.festivalPlaylist.update({ where: { id: currentSpotify.id }, data: { syncedAt: null } });
  playlist = await get();
  assert.equal(playlist.spotifyUrl, currentSpotifyUrl);
  assert.equal(playlist.coverage?.spotify, undefined);
  assert.equal(playlist.coverage?.youtubeMusic?.recordedAt, firstSync.toISOString());
});

test("public freshness separates edition-bound checks, publication and source failures", async () => {
  await clearCatalog();
  const slug = `freshness-${randomUUID()}`;
  await seedCatalog(db, {
    ...catalogSeed,
    festivals: [{ ...festival, slug }],
    editions: catalogSeed.editions.map((edition) => ({ ...edition, slug })),
  });
  const [archived, current] = await db.festivalEdition.findMany({
    where: { festival: { slug } },
    orderBy: { year: "asc" },
  });
  const now = new Date();
  const ago = (hours: number) => new Date(now.getTime() - hours * 3600_000);
  const read = () => readCatalog({ database: databaseOf(db), includeFreshness: true });
  const sitemapDates = async () =>
    Object.fromEntries(
      (await sitemap()).map(({ url, lastModified }) => [new URL(url).pathname, lastModified]),
    );
  const createSource = (
    suffix: string,
    options: { enabled: boolean; archived?: boolean; cadenceSeconds?: number },
  ) => {
    const edition = options.archived ? archived : current;
    return db.festivalSource.create({
      data: {
        url: new URL(suffix, festival.officialUrl).href,
        festivalSlug: slug,
        festivalId: edition.festivalId,
        editionId: edition.id,
        editionYear: edition.year,
        enabled: options.enabled,
        refreshPolicy: options.archived ? "archived" : "daily",
        cadenceSeconds: options.cadenceSeconds ?? 86400,
        strategies: ["json_ld_event"],
        // An operational lease success is not sufficient public evidence.
        lastSuccessAt: now,
      },
    });
  };

  const attempt = async (
    url: string,
    endedAt: Date,
    years: number[],
    overrides: {
      review?: boolean;
      hasEvidence?: boolean;
      noHttp?: boolean;
    } = {},
  ) => {
    const result: IngestionResult = {
      schemaVersion: 1,
      festivalSlug: slug,
      sourceUrl: url,
      fetchedAt: endedAt.toISOString(),
      changes: [],
      publishable: false,
      reviewReasons: overrides.review ? ["Ambiguous"] : [],
      candidate: {
        schemaVersion: 1,
        festivalSlug: slug,
        sourceUrl: url,
        fetchedAt: endedAt.toISOString(),
        observedEditionYears: years,
        warnings: [],
        evidence:
          overrides.hasEvidence === false
            ? []
            : [{ field: "startDate", sourceUrl: url, observedAt: endedAt.toISOString() }],
        startDate: festival.startDate,
      },
    };
    const { id: runId } = await createIngestionRun(databaseOf(db), {
      trigger: "TEST",
      sourceCommit: "test",
      totalSources: 1,
    });
    const { id: attemptId } = await db.ingestionAttempt.create({
      data: {
        runId,
        festivalSlug: slug,
        requestedUrl: url,
        httpStatus: overrides.noHttp ? null : 200,
        startedAt: endedAt,
        endedAt,
        durationMs: 0,
        parserVersions: {},
        status: overrides.review ? "REVIEW" : "UNCHANGED",
      },
    });
    await databaseOf(db).transaction((tx) =>
      recordIngestionCandidate(tx, {
        runId,
        attemptId,
        festivalSlug: slug,
        sourceYear: years[0],
        result,
      }),
    );
  };

  try {
    const noDates = await read();
    assert.equal(noDates.freshness.checkedAt, undefined);
    assert.equal(noDates.freshness.lastPublishedAt, undefined);
    assert.equal((await sitemapDates())[`/festivals/${slug}/`], undefined);

    const [active, disabled, old] = await Promise.all([
      createSource("live", { enabled: true }),
      createSource("disabled", { enabled: false }),
      createSource("old", { enabled: true, archived: true }),
    ]);
    await db.editionProvenance.createMany({
      data: [
        {
          editionId: current.id,
          field: "edition",
          url: active.url,
          checkedAt: ago(48),
          note: "Current edition evidence",
        },
        {
          editionId: archived.id,
          field: "edition",
          url: old.url,
          checkedAt: ago(1),
          note: "Archived edition evidence",
        },
        {
          editionId: current.id,
          field: "edition",
          url: active.url,
          checkedAt: ago(-24),
          note: "Future timestamp",
        },
      ],
    });
    await attempt(disabled.url, ago(1), [current.year]);
    await attempt(old.url, ago(1), [archived.year]);
    await attempt(active.url, ago(2), [archived.year]);
    await attempt(active.url, ago(2), [current.year, archived.year]);
    await attempt(active.url, ago(2), [current.year], { review: true });
    await attempt(active.url, ago(2), [current.year], { hasEvidence: false });
    await attempt(active.url, ago(2), [current.year], { noHttp: true });
    assert.equal((await read()).freshness.checkedAt, ago(48).toISOString());
    assert.equal((await read()).festivals[0].freshness?.lastSuccessfulSourceCheckAt, undefined);

    const { summarizeDataQuality } = await import("../lib/catalog/data-quality.ts");
    await db.festivalSource.update({ where: { id: active.id }, data: { enabled: false } });
    const retiredArchive = await db.festivalSource.create({
      data: {
        url: new URL("retired-archive", festival.officialUrl).href,
        festivalSlug: slug,
        festivalId: current.festivalId,
        editionId: current.id,
        editionYear: current.year,
        refreshPolicy: "archived",
        strategies: ["json_ld_event"],
        deprecatedAt: ago(24),
      },
    });
    const withoutMonitoredSource = await read();
    assert.equal(withoutMonitoredSource.festivals[0].sourceDeprecated, true);
    assert.equal(summarizeDataQuality(withoutMonitoredSource).notChecked, 1);
    assert.equal(summarizeDataQuality(withoutMonitoredSource).stale, 0);
    await db.festivalSource.delete({ where: { id: retiredArchive.id } });
    await db.festivalSource.update({ where: { id: active.id }, data: { enabled: true } });

    const validAt = ago(12);
    await attempt(active.url, validAt, [current.year]);
    const afterCheck = await read();
    assert.deepEqual(afterCheck.festivals[0].freshness, {
      checkedAt: validAt.toISOString(),
      lastSuccessfulSourceCheckAt: validAt.toISOString(),
      lastPublishedAt: undefined,
      sourceCheckStale: false,
    });
    assert.equal(afterCheck.freshness.checkedAt, validAt.toISOString());
    assert.equal((await sitemapDates())["/"], undefined, "a check is not a publication");

    await db.festivalSource.update({ where: { id: active.id }, data: { cadenceSeconds: 3600 } });
    assert.equal((await read()).festivals[0].freshness?.sourceCheckStale, true);
    await db.festivalSource.update({
      where: { id: active.id },
      data: {
        cadenceSeconds: 86400,
        consecutiveFailures: 1,
        lastAttemptAt: now,
        lastError: "private-error-fixture",
      },
    });
    const afterFailure = await read();
    assert.equal(afterFailure.festivals[0].freshness?.sourceCheckStale, true);
    assert.equal(afterFailure.freshness.checkedAt, validAt.toISOString());
    assert.equal(summarizeDataQuality(afterFailure).stale, 1);
    assert.doesNotMatch(
      JSON.stringify(afterFailure.festivals[0].freshness),
      /private-error-fixture/,
    );

    const publication = await databaseOf(db).transaction((tx) =>
      publishAdminFestivalChange(tx, {
        actorLabel: "private-actor-fixture",
        change: {
          id: slug,
          resourceKey: slug,
          field: "city",
          beforeValue: festival.city,
          afterValue: "Updated City",
          sourceEvidence: null,
          parserRunId: null,
        },
      }),
    );
    assert.ok(publication);
    const published = publication.createdAt.toISOString();
    const archivePublished = new Date(Math.max(Date.now(), publication.createdAt.getTime()));
    await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: `${slug}-archived`,
        festivalSlug: slug,
        editionYear: archived.year,
        actorLabel: "private-actor-fixture",
        fields: ["lineup"],
        createdAt: archivePublished,
      },
    });
    const afterPublication = await read();
    assert.equal(afterPublication.festivals[0].city, "Updated City");
    assert.deepEqual(afterPublication.freshness, {
      checkedAt: validAt.toISOString(),
      lastPublishedAt: published,
    });
    assert.equal(
      afterPublication.editions.find((item) => item.editionYear === archived.year)?.freshness
        ?.lastPublishedAt,
      archivePublished.toISOString(),
    );
    assert.doesNotMatch(
      JSON.stringify(afterPublication.festivals[0].freshness),
      /private-actor-fixture/,
    );
    const dates = await sitemapDates();
    assert.equal(dates["/"], published);
    assert.equal(dates[`/festivals/${slug}/`], published);
    // A city change is visible on the current festival, country/month cards
    // and the appearing artist's page, but not on the edition dossier or listing.
    for (const path of ["/artists/sample-artist/", "/countries/de/", "/months/06/"]) {
      assert.equal(dates[path], published, path);
    }
    assert.equal(dates[`/festivals/${slug}/2027/`], undefined);
    assert.equal(dates[`/festivals/${slug}/2026/`], archivePublished.toISOString());
    for (const path of ["/archive/", "/editions/2026/"])
      assert.equal(dates[path], archivePublished.toISOString(), path);
    for (const path of ["/submit/", "/editions/2027/"]) {
      assert.ok(path in dates);
      assert.equal(dates[path], undefined);
    }
    assert.ok(!("/months/12/" in dates));
    await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: `${slug}-future`,
        festivalSlug: slug,
        editionYear: current.year,
        actorLabel: "private-actor-fixture",
        fields: ["name"],
        createdAt: ago(-72),
      },
    });
    await db.festivalEdition.update({ where: { id: current.id }, data: { snapshotAt: ago(-72) } });
    assert.deepEqual(await sitemapDates(), dates, "future evidence may not change the sitemap");

    const arrival = await db.catalogPublication.create({
      data: {
        source: "INGESTION",
        sourceId: `${slug}-reviewed-arrival`,
        festivalSlug: slug,
        editionYear: current.year,
        actorLabel: "fixture",
        fields: ["arrival"],
        createdAt: new Date(),
      },
    });
    const arrivalDates = await sitemapDates();
    const arrivalDate = arrival.createdAt.toISOString();
    assert.equal(arrivalDates[`/festivals/${slug}/`], arrivalDate);
    assert.equal(arrivalDates[`/festivals/${slug}/2027/`], arrivalDate);
    for (const path of ["/archive/", "/editions/2027/", "/countries/de/", "/months/06/"]) {
      assert.equal(arrivalDates[path], dates[path], path);
    }

    const reviewedTicket = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: `${slug}-reviewed-ticket`,
        festivalSlug: slug,
        editionYear: current.year,
        actorLabel: "fixture",
        evidence: { reviewPolicy: "openclaw-import-conflicts-v1" },
        fields: ["ticketsUrl"],
      },
    });
    const updatedDates = await sitemapDates();
    assert.equal(updatedDates[`/festivals/${slug}/2027/`], reviewedTicket.createdAt.toISOString());
    assert.equal(updatedDates["/editions/2027/"], undefined);
    assert.equal(updatedDates[`/festivals/${slug}/2026/`], archivePublished.toISOString());
    const finalLineup = await db.catalogPublication.create({
      data: {
        source: "ADMIN",
        sourceId: `${slug}-reviewed-final-lineup`,
        festivalSlug: slug,
        editionYear: current.year,
        actorLabel: "fixture",
        evidence: { reviewPolicy: "openclaw-import-conflicts-v1" },
        fields: ["finalLineup"],
      },
    });
    const finalDates = await sitemapDates();
    for (const path of [
      "/",
      `/festivals/${slug}/`,
      `/festivals/${slug}/2027/`,
      "/countries/de/",
      "/months/06/",
      "/editions/2027/",
    ]) {
      assert.equal(finalDates[path], finalLineup.createdAt.toISOString(), path);
    }
    for (const path of ["/artists/sample-artist/", "/archive/", "/editions/2026/"]) {
      assert.equal(finalDates[path], updatedDates[path], path);
    }
    const overview = await db.catalogPublication.create({
      data: {
        source: "INGESTION",
        sourceId: `${slug}-overview`,
        festivalSlug: slug,
        editionYear: current.year,
        actorLabel: "fixture",
        fields: ["overview"],
      },
    });
    const overviewDates = await sitemapDates();
    for (const path of ["/", `/festivals/${slug}/`, `/festivals/${slug}/2027/`]) {
      assert.equal(overviewDates[path], overview.createdAt.toISOString(), path);
    }
    for (const path of [
      "/editions/2027/",
      "/countries/de/",
      "/months/06/",
      `/festivals/${slug}/2026/`,
    ]) {
      assert.equal(overviewDates[path], finalDates[path], path);
    }
  } finally {
    // Publication receipts are append-only; the unique fixture slug isolates reruns.
    await db.ingestionCandidate.deleteMany({ where: { festivalSlug: slug } });
  }
});

test("reviewed public venue changes advance only homepage and festival sitemap dates", async () => {
  // Publications are append-only; the unique slug isolates reruns.
  const slug = `venue-fixture-${randomUUID()}`;
  const organizerHost = `${slug}.example`;
  const countryCode = "CZ";
  const sourceUrl = `https://${organizerHost}/about`;
  await seedCatalog(db, {
    ...catalogSeed,
    festivals: [
      {
        ...festival,
        slug,
        countryCode,
        city: "Jaroměř",
        officialUrl: `https://${organizerHost}/`,
      },
    ],
    editions: catalogSeed.editions.map((edition) => ({ ...edition, slug })),
  });
  const sitemapDates = async () =>
    Object.fromEntries(
      (await sitemap()).map(({ url, lastModified }) => [new URL(url).pathname, lastModified]),
    );
  const before = await sitemapDates();
  const { id: editionId } = await db.festivalEdition.findFirstOrThrow({
    where: { year: 2027, festival: { slug } },
  });
  const none = { none: "Fixture venue" };
  const publishVenue = async (name: string) => {
    const data = {
      editionYear: 2027,
      countryCode,
      organizerHost,
      city: "Jaroměř",
      name,
      sourceUrl,
      latitude: 50.25,
      longitude: 15.75,
      checkedOn: new Date("2026-11-01"),
    };
    await db.editionVenue.upsert({
      where: { editionId },
      create: { ...data, editionId },
      update: data,
    });
    await createPublication(databaseOf(db), {
      source: "INGESTION",
      sourceId: `${slug}:${name}`,
      festivalSlug: slug,
      editionId,
      editionYear: 2027,
      actorLabel: "fixture",
      fields: ["venue"],
      evidence: { sourceUrl },
      effects: { sourceNote: none, sourceClock: none, festivalAlert: none, playlist: none },
    });
  };
  await publishVenue("Updated fixture venue");
  const { festivals } = await new DatabaseCatalogRepository(databaseOf(db)).read();
  assert.equal(festivals.find((item) => item.slug === slug)?.venue?.name, "Updated fixture venue");
  const receipt = await db.catalogPublication.findFirstOrThrow({
    where: { festivalSlug: slug, editionYear: 2027, fields: { has: "venue" } },
  });
  const lastModified = receipt.createdAt.toISOString();
  const expected = (date: string) => ({ ...before, "/": date, [`/festivals/${slug}/`]: date });
  const published = await sitemapDates();
  assert.deepEqual(published, expected(lastModified));

  await publishVenue("Renamed fixture venue");
  const renamed = await db.catalogPublication.findFirstOrThrow({
    where: { festivalSlug: slug, editionYear: 2027, fields: { has: "venue" } },
    orderBy: { createdAt: "desc" },
  });
  assert.ok(renamed.createdAt > receipt.createdAt);
  assert.deepEqual(await sitemapDates(), expected(renamed.createdAt.toISOString()));
});

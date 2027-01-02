import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { joinedArtistPath, readArtistPage } from "../lib/artist-page.ts";
import { setlistKey } from "../lib/catalog/artist-setlists.ts";
import { joinArtists } from "../lib/catalog/join-artists.ts";
import { rosterFingerprint } from "../lib/catalog/lineup-proof.ts";
import { addSeparateArtist, freeArtistSlug } from "../lib/catalog/new-artist.ts";
import { publishedChangeReader } from "../lib/catalog/public-history-changes.ts";
import { readPublicAnnouncements } from "../lib/catalog/public-history.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { trackPolicyKey, repertoireBindingKey } from "../lib/catalog/spotify-repertoire.ts";
import { catalogSeed } from "./support/catalog.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { seedCatalog } from "./support/seed-catalog.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const festivalSlug = "synthetic-fest";
const run = `join-${randomUUID().slice(0, 8)}`;
const slug = (name: string) => `${run}-${name}`;
const review = { actorLabel: "join-test", evidence: "https://official.example.test/artist" };
const input = { from: slug("old"), into: slug("new"), ...review };

const createArtist = (name: string, data: object = {}) =>
  db.artist.create({
    data: {
      slug: slug(name),
      name: `${run} ${name}`,
      aliases: [],
      genres: [],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      ...data,
    },
  });
const editionOf = (year: number) =>
  db.festivalEdition.findFirstOrThrow({ where: { festival: { slug: festivalSlug }, year } });
/** Everything that the join may write, apart from other tests' rows. */
const stored = async () =>
  JSON.stringify([
    await db.artist.findMany({
      where: { slug: { startsWith: run } },
      include: {
        identities: true,
        links: true,
        provenance: true,
        appearances: true,
        artistWatches: true,
        formerArtists: true,
        lineupDays: true,
      },
      orderBy: { slug: "asc" },
    }),
    await db.adminAuditEntry.count({ where: { action: "artist.join" } }),
    await db.operationalState.findMany({
      where: { key: { contains: run } },
      orderBy: { key: "asc" },
    }),
  ]);

/** Publications and audit entries are append-only and stay. */
async function removeFixtures() {
  await db.operationalState.deleteMany({ where: { key: { contains: run } } });
  await db.adminChange.deleteMany({ where: { resourceKey: { startsWith: run } } });
  await db.lineupEntry.deleteMany({ where: { artist: { slug: { startsWith: run } } } });
  await db.artist.deleteMany({ where: { slug: { startsWith: run } } });
  await db.user.deleteMany({ where: { id: { startsWith: run } } });
}
test.before(() => seedCatalog(db, catalogSeed));
test.afterEach(removeFixtures);
test.after(async () => {
  await seedCatalog(db, catalogSeed);
  await db.$disconnect();
});

test("two records of one act become one, and nothing that names the old one is lost", async () => {
  const [current, past] = [await editionOf(2027), await editionOf(2026)];
  const spotifyUrl = "https://open.spotify.com/artist/0123456789abcdefABCDEF";
  const checkedAt = new Date("2026-12-01T00:00:00.000Z");
  const proof = { source: "musicbrainz", url: "https://musicbrainz.org/artist/x", checkedAt };
  const from = await createArtist("old", {
    aliases: [`${run} OLD!`],
    origin: "Norway",
    genres: ["black metal"],
    identityState: "LINKED",
    identities: { create: { provider: "spotify", externalId: `${run}-spotify` } },
    links: {
      create: [
        { label: "Spotify", source: "spotify", url: spotifyUrl, verified: true },
        { label: "Official site", source: "official", url: "https://old.example/", verified: true },
        { label: "Instagram", source: "official", url: "https://www.instagram.com/works/" },
      ].map((link) => ({ ...link, verified: true })),
    },
    provenance: {
      create: [
        { field: "origin", ...proof },
        { field: "spotifyIdentity", ...proof },
        { field: "genres", ...proof },
      ],
    },
    repertoires: {
      create: [
        { provider: "spotify", songs: ["new"], checkedAt },
        { provider: "youtube_music", songs: ["old"], checkedAt: new Date(0) },
      ],
    },
  });
  const into = await createArtist("new", {
    genres: ["doom metal"],
    identities: { create: { provider: "musicbrainz", externalId: randomUUID() } },
    links: {
      create: [
        { label: "Official site", source: "official", url: "https://new.example/", verified: true },
        { label: "Spotify", source: "musicbrainz", url: spotifyUrl, position: 1 },
        {
          label: "Instagram",
          source: "official",
          url: "https://www.instagram.com/gone/",
          verified: true,
          withdrawnReason: "gone",
          position: 2,
        },
      ],
    },
    repertoires: {
      create: [
        { provider: "spotify", songs: [], checkedAt: new Date(0) },
        { provider: "youtube_music", songs: ["new"], checkedAt },
      ],
    },
  });
  // Both spellings are on the bill of 2027, only the old one on that of 2026.
  await db.lineupEntry.createMany({
    data: [
      { editionId: current.id, artistId: into.id, billing: "LINEUP", position: 901 },
      { editionId: current.id, artistId: from.id, billing: "HEADLINER", position: 902 },
      { editionId: past.id, artistId: from.id, billing: "LINEUP", position: 903 },
    ],
  });
  for (const { id } of [current, past])
    await db.festivalEdition.update({
      where: { id },
      data: {
        finalLineupFingerprint: rosterFingerprint(
          id,
          await db.lineupEntry.findMany({ where: { editionId: id } }),
        ),
      },
    });
  await db.timetablePerformance.create({
    data: {
      editionId: current.id,
      artistId: from.id,
      artistName: from.name,
      date: new Date("2027-06-10"),
      stage: run,
      start: "20:00",
    },
  });
  // The days of the record that stays were read for earlier dates of the festival, so no page shows them.
  const day = { status: "ANNOUNCED" as const, sourceUrl: "https://official.example.test/days" };
  const dates = { startDate: current.startDate!, endDate: current.endDate! };
  const stale = new Date(dates.startDate.getTime() - 7 * 86_400_000);
  await db.editionLineupDayAllocation.createMany({
    data: [
      { ...day, ...dates, dates: [dates.startDate], artistId: from.id },
      { ...day, startDate: stale, endDate: stale, dates: [stale], artistId: into.id },
    ].map((row) => ({ ...row, editionId: current.id, observedAt: checkedAt })),
  });
  const setlists = { payload: { run }, updatedAt: checkedAt };
  await db.operationalState.create({ data: { key: setlistKey(from.id, run), ...setlists } });
  const users = ["both", "earlier", "only-old"].map((name) => slug(name));
  for (const id of users) await db.user.create({ data: { id, email: `${id}@example.test` } });
  await db.artistWatch.createMany({
    data: [
      { userId: users[0], artistId: from.id, channel: "EMAIL" },
      { userId: users[0], artistId: into.id, channel: "EMAIL", enabled: false },
      { userId: users[1], artistId: from.id, channel: "EMAIL" },
      { userId: users[2], artistId: from.id, channel: "EMAIL" },
    ],
  });
  // This user followed the other spelling as well, after the old one had been announced.
  const { activatedAt: since } = await db.artistWatch.findFirstOrThrow({
    where: { userId: users[1] },
  });
  const watch = { userId: users[1], artistId: into.id, channel: "EMAIL" as const };
  await db.artistWatch.create({
    data: { ...watch, frequency: "WEEKLY", activatedAt: new Date(since.getTime() + 60_000) },
  });
  const publication = {
    source: "INGESTION" as const,
    affectedArtistIds: [from.id, into.id],
    evidence: {},
  };
  // The second receipt names only the record that goes.
  for (const affectedArtistIds of [publication.affectedArtistIds, [from.id]])
    await db.catalogPublication.create({
      data: {
        ...publication,
        affectedArtistIds,
        sourceId: `${run}:${affectedArtistIds.length}`,
        festivalSlug,
        editionYear: 2027,
        actorLabel: "fixture",
        fields: ["lineup"],
      },
    });
  const effects = async () => [
    await db.catalogPlaylistRefresh.count(),
    await db.notificationEvent.count(),
    await db.catalogPublication.count(),
  ];
  const [before, unchanged] = [await effects(), await stored()];

  const preview = await joinArtists(databaseOf(db), input);
  assert.equal(preview.status, "preview");
  assert.equal(await stored(), unchanged);

  const joined = await joinArtists(databaseOf(db), input, true);
  assert.deepEqual(joined, {
    status: "joined",
    slug: into.slug,
    name: into.name,
    aliases: [from.name, `${run} OLD!`],
    editions: [`${festivalSlug} 2026`, `${festivalSlug} 2027`],
    onOneBill: [`${festivalSlug} 2027`],
    movedFields: ["origin", "spotifyIdentity"],
  });
  assert.deepEqual({ ...preview, status: "joined" }, joined);
  assert.deepEqual(await effects(), before);

  assert.equal(await db.artist.count({ where: { slug: from.slug } }), 0);
  const artist = await db.artist.findUniqueOrThrow({
    where: { slug: into.slug },
    include: {
      identities: true,
      links: { orderBy: { position: "asc" } },
      provenance: true,
      appearances: { orderBy: { position: "asc" } },
      timetable: true,
      repertoires: true,
      artistWatches: { orderBy: { userId: "asc" } },
      lineupDays: true,
    },
  });
  assert.deepEqual([artist.origin, artist.genres], ["Norway", ["doom metal"]]);
  assert.equal(artist.identityState, "LINKED");
  assert.equal(artist.enrichmentCheckedAt, null);
  assert.deepEqual(artist.identities.map(({ provider }) => provider).sort(), [
    "musicbrainz",
    "spotify",
  ]);
  assert.deepEqual(
    artist.links.map(({ url, verified }) => [url, verified]),
    [
      ["https://new.example/", true],
      [spotifyUrl, true],
      ["https://www.instagram.com/works/", true],
    ],
  );
  assert.deepEqual(artist.provenance.map(({ field }) => field).sort(), [
    "origin",
    "spotifyIdentity",
  ]);
  assert.deepEqual(
    artist.appearances.map(({ billing, position }) => [billing, position]),
    [
      ["HEADLINER", 902],
      ["LINEUP", 903],
    ],
  );
  assert.equal(artist.timetable.length, 1);
  assert.deepEqual(artist.repertoires.map(({ provider, songs }) => [provider, songs]).sort(), [
    ["spotify", ["new"]],
    ["youtube_music", ["new"]],
  ]);
  assert.deepEqual(
    artist.artistWatches.map(({ userId, enabled }) => [userId, enabled]),
    users.map((id) => [id, true]),
  );
  const { activatedAt, frequency } = artist.artistWatches[1];
  assert.deepEqual([activatedAt, frequency], [since, "WEEKLY"]);
  assert.deepEqual(
    artist.lineupDays.map((row) => row.dates),
    [[dates.startDate]],
  );
  const moved = await db.operationalState.findUniqueOrThrow({
    where: { key: setlistKey(into.id, run) },
  });
  assert.deepEqual([moved.payload, moved.updatedAt], [setlists.payload, checkedAt]);

  const catalog = await readCatalog({ database: databaseOf(db) });
  const edition = catalog.editions.filter(({ slug }) => slug === festivalSlug);
  assert.ok(edition.every(({ finalLineup }) => finalLineup));
  const names = edition.find(({ editionYear }) => editionYear === 2027)!;
  assert.deepEqual(
    [...names.headliners, ...names.lineup].filter((name) => name.startsWith(run)),
    [into.name],
  );
  const { legacyFavoriteSlugs } = catalog.discoveryLineups;
  assert.equal(legacyFavoriteSlugs[`artist:${from.slug}`], into.slug);
  assert.equal(legacyFavoriteSlugs[from.name], into.slug);
  assert.equal(await joinedArtistPath(from.slug), `/artists/${into.slug}/`);
  assert.equal(await joinedArtistPath(into.slug), null);
  assert.equal(await joinedArtistPath("no-such-artist"), null);
  // Outside of discovery, for example after the edition, the page still knows the old favourite.
  await db.festivalEdition.updateMany({
    where: { festival: { slug: festivalSlug } },
    data: { recordState: "ARCHIVED" },
  });
  const page = (await readArtistPage(into.slug))!;
  assert.equal(page.appearances.length, 0);
  assert.equal(page.legacySlugs[`artist:${from.slug}`], into.slug);

  const read = await publishedChangeReader(databaseOf(db), festivalSlug, [publication]);
  assert.deepEqual(read(publication, ["lineup"]), [{ field: "actsAdded", acts: [into.name] }]);
  const filters = { country: "", days: null, page: 1 };
  const feed = await readPublicAnnouncements(databaseOf(db), { ...filters, artist: into.slug });
  assert.equal(feed.entries.length, 2);

  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: "artist.join", resourceKey: into.slug },
  });
  assert.equal((audit.beforeValue as { from: { id: string } }).from.id, from.id);
  assert.doesNotMatch(JSON.stringify(audit), new RegExp(users[0]));

  // Repeated, the command has nothing left to do. The old address is not given to another act.
  const after = await stored();
  assert.equal((await joinArtists(databaseOf(db), input, true)).status, "finished");
  assert.equal(await stored(), after);
  await db.artist.update({ where: { id: into.id }, data: { aliases: [] } });
  const separate = await addSeparateArtist(databaseOf(db), {
    name: from.name,
    separateFrom: [],
    ...review,
  });
  assert.equal(separate.slug, `${from.slug}-2`);
});

test("of two links to one site or network, a join keeps a working one, then a reviewed one", async () => {
  const works = { verified: true, automatic: false, withdrawnReason: null };
  const automatic = { ...works, automatic: true };
  const gone = { ...works, withdrawnReason: "gone" };
  for (const [old, present, stays] of [
    [works, automatic, "old"],
    [automatic, works, "new"],
    [works, works, "new"],
    [automatic, automatic, "new"],
    [gone, automatic, "new"],
    [automatic, gone, "old"],
    [gone, { ...gone, automatic: true }, "old"],
  ] as const) {
    const withSite = (name: string, link: typeof old) =>
      createArtist(name, {
        links: {
          create: {
            label: "Official site",
            source: "official",
            url: `https://${name}.example/`,
            ...link,
          },
        },
      });
    await withSite("old", old);
    const { id } = await withSite("new", present);
    await joinArtists(databaseOf(db), input, true);
    const links = await db.artistLink.findMany({ where: { artistId: id } });
    assert.deepEqual(
      links.map(({ url, automatic }) => [url, automatic]),
      [[`https://${stays}.example/`, (stays === "old" ? old : present).automatic]],
    );
    await removeFixtures();
  }
});

test("a song list survives a join only if it was made under all rules", async () => {
  const [ruledAt, before, after] = [2, 1, 3].map((day) => new Date(Date.UTC(2026, 11, day)));
  const songs = (checkedAt: Date) => ({
    repertoires: { create: { provider: "spotify", songs: [], checkedAt } },
  });
  const rule = (excluded: boolean) => ({
    schemaVersion: 1,
    excluded,
    reviewedOriginal: false,
    blockedPrimaryNames: [],
    blockedVersionHints: [],
  });
  // Neither act is on the bill of this edition. Its rule stays all the same.
  const edition = { festivalSlug, editionYear: 2026 };
  for (const { scope, excluded, old, stays } of [
    { scope: undefined, excluded: false, old: after, stays: after },
    { scope: undefined, excluded: false, old: before, stays: null },
    { scope: undefined, excluded: true, old: after, stays: null },
    { scope: edition, excluded: true, old: after, stays: after },
  ]) {
    const from = await createArtist("old", songs(old));
    const into = await createArtist("new", songs(new Date("2026-12-04T00:00:00.000Z")));
    await db.operationalState.create({
      data: { key: trackPolicyKey(from.slug, scope), payload: rule(excluded), updatedAt: ruledAt },
    });
    await joinArtists(databaseOf(db), input, true);
    const moved = await db.operationalState.findUniqueOrThrow({
      where: { key: trackPolicyKey(into.slug, scope) },
    });
    assert.deepEqual([moved.payload, moved.updatedAt], [rule(excluded), ruledAt]);
    const lists = await db.artistRepertoire.findMany({ where: { artistId: into.id } });
    assert.deepEqual(
      lists.map(({ checkedAt }) => checkedAt),
      stays ? [stays] : [],
    );
    await removeFixtures();
  }
});

test("an import does not give the address of a joined record to a new act", async () => {
  await createArtist("old");
  await createArtist("new");
  await joinArtists(databaseOf(db), input, true);
  const freeSlug = async (address: string) =>
    freeArtistSlug(databaseOf(db), address, await db.artist.findMany({ select: { slug: true } }));
  assert.equal(await freeSlug(input.from), `${input.from}-2`);
  assert.equal(await freeSlug(slug("other")), slug("other"));
  // The next number can already belong to a living record.
  await createArtist("old-2");
  assert.equal(await freeSlug(input.from), `${input.from}-3`);
});

test("a join chain leads every old address to the last record", async () => {
  await createArtist("old");
  await createArtist("middle");
  const last = await createArtist("new");
  // An artist who only played in past years has a page as well.
  const { id: editionId } = await editionOf(2026);
  await db.lineupEntry.create({
    data: { editionId, artistId: last.id, billing: "LINEUP", position: 904 },
  });
  await joinArtists(databaseOf(db), { ...input, into: slug("middle") }, true);
  await joinArtists(databaseOf(db), { ...input, from: slug("middle") }, true);
  for (const name of ["old", "middle"])
    assert.equal(await joinedArtistPath(slug(name)), `/artists/${last.slug}/`);
});

test("doubtful joins are refused and change nothing", async () => {
  const from = await createArtist("old", {
    identities: { create: { provider: "spotify", externalId: `${run}-a` } },
  });
  const into = await createArtist("new", {
    identities: { create: { provider: "spotify", externalId: `${run}-b` } },
  });
  const refuse = async (reason: RegExp, change: Partial<typeof input> = {}) => {
    const before = await stored();
    for (const apply of [false, true])
      await assert.rejects(joinArtists(databaseOf(db), { ...input, ...change }, apply), reason);
    assert.equal(await stored(), before);
  };
  await refuse(/Both artists have an own spotify ID/);
  await db.artistIdentity.deleteMany({ where: { artistId: from.id } });

  const third = await createArtist("third", { aliases: [from.name.toUpperCase()] });
  await refuse(/also belongs to .*third/);
  await db.artist.delete({ where: { id: third.id } });

  const change = { resourceKind: "ARTIST" as const, resourceKey: from.slug, field: "biography" };
  const { id } = await db.adminChange.create({
    data: { ...change, baseRevision: 0, beforeValue: "", afterValue: "text", sourceEvidence: {} },
  });
  await refuse(/Open changes: .*old biography/);
  await db.adminChange.delete({ where: { id } });

  const rule = (excluded: boolean) => ({
    schemaVersion: 1,
    excluded,
    reviewedOriginal: false,
    blockedPrimaryNames: [],
    blockedVersionHints: [],
  });
  await db.operationalState.createMany({
    data: [
      { key: trackPolicyKey(from.slug), payload: rule(true) },
      { key: trackPolicyKey(into.slug), payload: rule(false) },
    ],
  });
  await refuse(/different reviewed song rule/);
  await db.operationalState.deleteMany({ where: { key: { contains: run } } });

  const { id: editionId, startDate, endDate } = await editionOf(2027);
  const days = { editionId, startDate: startDate!, endDate: endDate!, observedAt: new Date() };
  await db.editionLineupDayAllocation.createMany({
    data: [
      { ...days, artistId: from.id, dates: [startDate!] },
      { ...days, artistId: into.id, dates: [endDate!] },
    ].map((row) => ({ ...row, status: "ANNOUNCED" as const, sourceUrl: review.evidence })),
  });
  await refuse(/different days at synthetic-fest 2027/);
  await db.editionLineupDayAllocation.deleteMany({ where: { artistId: from.id } });

  // The profile of the old record does not name the other one.
  await db.operationalState.create({
    data: { key: repertoireBindingKey(from.slug), payload: { profileKey: `${run}:v1` } },
  });
  await refuse(/Missing or mismatched repertoire binding/);
  await db.operationalState.deleteMany({ where: { key: { contains: run } } });

  await refuse(/Unknown artist slug/, { from: slug("missing") });
  await refuse(/Unknown artist slug/, { into: slug("missing") });
  await refuse(/Two different artists/, { into: from.slug });
  await refuse(/evidence required/, { evidence: " " });
});

import { databaseOf } from "../lib/database.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  setlistKey,
  setlistKeyPrefix,
  readArtistSetlists,
} from "../lib/catalog/artist-setlists.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { refreshArtistSetlists } from "../scripts/refresh-artist-setlists.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = "setlist-job-";
const apiKey = "synthetic-key-never-logged";
const quotaKey = "recent-setlists-api-v1";
const dayMs = 86_400_000;
const start = Date.parse("2026-12-20T12:00:00Z");
const client = createPrismaClient();
const everything = databaseOf(client);
const { Artist, FestivalEdition, OperationalState } = everything.orm.public;
// Other suites can leave artists behind; the job must see only the artists of this test.
const ownArtists = Artist.where((row) => row.slug.like(`${prefix}%`));
const database = {
  raw: everything.raw,
  query: everything.query,
  orm: { public: { Artist: ownArtists, FestivalEdition, OperationalState } },
} as unknown as typeof everything;

async function removeFixtures() {
  await client.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  await client.artist.deleteMany({ where: { slug: { startsWith: prefix } } });
  await client.operationalState.deleteMany({
    where: {
      OR: [
        { key: { in: ["artist-setlists", quotaKey] } },
        { key: { startsWith: setlistKeyPrefix + prefix } },
      ],
    },
  });
}

/** The identifier is also the slug, so requests and stored rows name their artist. */
async function artist(
  name: string,
  { state = "LINKED", mbid = randomUUID() as string, setlistFm = "" } = {},
) {
  const id = `${prefix}${name}-${randomUUID()}`;
  await client.artist.create({
    data: {
      id,
      slug: id,
      name: id,
      aliases: [],
      genres: [],
      identityState: state as "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      identities: {
        create: Object.entries({ musicbrainz: mbid, setlistFm })
          .filter(([, externalId]) => externalId)
          .map(([provider, externalId]) => ({ provider, externalId })),
      },
    },
  });
  return { id, mbid, key: setlistKey(id, mbid) };
}

async function announce(artistId: string, endDate: string) {
  const slug = prefix + randomUUID();
  await client.festival.create({
    data: {
      slug,
      name: slug,
      country: "Testland",
      countryCode: "DE",
      officialUrl: "https://festival.example.test/",
      editions: {
        create: {
          year: Number(endDate.slice(0, 4)),
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          startDate: new Date(endDate),
          endDate: new Date(endDate),
          sourceUpdatedAt: new Date(start),
          lineup: { create: { artistId, billing: "LINEUP", position: 0 } },
        },
      },
    },
  });
}

const answer = (mbid: string, songs = ["Hit"]) =>
  Response.json({
    setlist: [19, 18, 17].map((day) => ({
      id: `1234ab${day}`,
      eventDate: `${day}-12-2026`,
      url: `https://www.setlist.fm/setlist/synthetic/2026/hall-1234ab${day}.html`,
      artist: { mbid },
      venue: { name: "Sample Hall", city: { name: "Sample City" } },
      sets: { set: [{ song: songs.map((name) => ({ name })) }] },
    })),
  });

/** One hourly run: claims the lease again and never waits in real time. */
async function run(
  days: number,
  respond: (mbid: string) => Response = (mbid) => answer(mbid),
  options: { maxRequests?: number; apiKey?: string } = {},
) {
  let clock = start + days * dayMs;
  const requested: string[] = [];
  const lease = await claimOperationalState(databaseOf(client), "artist-setlists");
  try {
    const summary = await refreshArtistSetlists({
      database,
      lease,
      apiKey,
      now: () => new Date(clock),
      wait: async () => void (clock += 1_100),
      request: async (url, init) => {
        const mbid = String(url).split("/").at(-2)!;
        assert.equal(new Headers(init?.headers).get("x-api-key"), apiKey);
        requested.push(mbid);
        return respond(mbid);
      },
      ...options,
    });
    const saved = await client.operationalState.findMany({
      where: { OR: [{ key: "artist-setlists" }, { key: { startsWith: setlistKeyPrefix } }] },
    });
    assert.ok(!JSON.stringify([summary, saved]).includes(apiKey));
    return { requested, ...summary };
  } finally {
    await lease.release();
  }
}
const page = (id: string, days: number) =>
  readArtistSetlists(id, databaseOf(client), new Date(start + days * dayMs));

test.beforeEach(removeFixtures);
test.after(async () => {
  await removeFixtures();
  await client.$disconnect();
});

test("coming festival appearances come first and unverified identities are skipped", async () => {
  const idle = await artist("a-idle");
  const past = await artist("b-past");
  const coming = await artist("c-coming");
  await announce(past.id, "2026-08-01");
  await announce(coming.id, "2027-08-01");
  await artist("none", { mbid: "" });
  await artist("unresolved", { state: "UNRESOLVED" });
  await artist("conflict", { setlistFm: randomUUID() });

  const first = await run(0, undefined, { maxRequests: 2 });
  assert.deepEqual(first.requested, [coming.mbid, idle.mbid]);
  assert.equal(first.updated, 2);
  assert.equal(first.deferred, 1);
  assert.equal(first.stopped, "requestLimit");
  assert.deepEqual(first.catalogue, { checked: 2, withShows: 2 });
  assert.deepEqual(first.skipped, {
    noMusicBrainzIdentity: 1,
    unverifiedIdentity: 1,
    conflictingIdentity: 1,
  });
  // Only the artist left over is due in the next run, and all are due again after seven days.
  assert.deepEqual((await run(0.1)).requested, [past.mbid]);
  assert.deepEqual((await run(6.9)).requested, []);
  assert.deepEqual((await run(7.2)).requested, [coming.mbid, idle.mbid, past.mbid]);

  const { checkedAt, ...shown } = (await page(coming.id, 7.2))!;
  assert.equal(checkedAt.slice(0, 10), "2026-12-27");
  assert.deepEqual(shown, {
    shows: [19, 18, 17].map((day) => ({
      date: `2026-12-${day}`,
      venue: "Sample Hall",
      city: "Sample City",
      url: `https://www.setlist.fm/setlist/synthetic/2026/hall-1234ab${day}.html`,
    })),
    mostPlayed: {
      from: "2026-12-17",
      to: "2026-12-19",
      shows: 3,
      songs: [{ name: "Hit", shows: 3 }],
    },
  });
});

test("an error keeps the last good set lists with their true date", async () => {
  const broken = await artist("a-broken");
  const other = await artist("b-other");
  await run(0);
  const good = await page(broken.id, 0.1);
  assert.equal(good?.checkedAt.slice(0, 10), "2026-12-20");

  // An unusable answer for one artist does not stop the others, and it is repeated once a day.
  const foreign = (mbid: string) => answer(mbid === broken.mbid ? randomUUID() : mbid, ["New"]);
  const second = await run(8, foreign);
  assert.deepEqual(second.requested, [broken.mbid, other.mbid]);
  assert.equal(second.failed, 1);
  assert.equal(second.stopped, null);
  assert.equal((await page(other.id, 8))?.mostPlayed?.songs[0].name, "New");
  assert.deepEqual(await page(broken.id, 8), good);
  assert.equal((await run(8.5, foreign)).waiting, 1);
  assert.deepEqual((await run(9.1, foreign)).requested, [broken.mbid]);

  // setlist.fm allows only short copies: without a new check the data disappears.
  assert.deepEqual(await page(broken.id, 29), good);
  assert.equal(await page(broken.id, 31), undefined);
  await run(31, foreign);
  assert.equal(await client.operationalState.count({ where: { key: broken.key } }), 0);
});

test("a rate limit or an outage ends the run, and Retry-After blocks later runs", async () => {
  const one = await artist("a-one");
  const two = await artist("b-two");
  const three = await artist("c-three");
  const hour = 1 / 24;
  const outage = await run(0, () => new Response("down", { status: 503 }));
  assert.deepEqual(outage.requested, [one.mbid]);
  assert.equal(outage.stopped, "unavailable");
  assert.equal(outage.deferred, 2);

  const headers = { "retry-after": "7200" };
  const limited = await run(hour, () => new Response(null, { status: 429, headers }));
  assert.deepEqual(limited.requested, [two.mbid]);
  assert.equal(limited.stopped, "rateLimit");
  const paused = await run(2 * hour);
  assert.deepEqual(paused.requested, []);
  assert.equal(paused.stopped, "rateLimit");
  // The two failed checks wait for a day. The third artist was never requested and stays due.
  assert.deepEqual([paused.failed, paused.waiting, paused.deferred], [0, 2, 1]);
  assert.equal((await run(4 * hour, undefined, { apiKey: "" })).stopped, "missingKey");
  assert.deepEqual((await run(4 * hour)).requested, [three.mbid]);
});

test("a changed identity hides the set lists of the previous one", async () => {
  const { id } = await artist("moved");
  await run(0);
  assert.ok(await page(id, 0));
  await client.artistIdentity.updateMany({
    where: { artistId: id },
    data: { externalId: randomUUID() },
  });
  assert.equal(await page(id, 0), undefined);
  assert.equal(await page(prefix + "missing", 0), undefined);
});

test("a failed run names its reason without connection details", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/refresh-artist-setlists.ts"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://setlist-user:setlist-secret@127.0.0.1:1/setlist-database",
        SETLIST_API_KEY: apiKey,
      },
    },
  );
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /^Set list refresh failed; stored set lists kept: [\w ]+\n$/);
  assert.doesNotMatch(stderr, /setlist-|127\.0\.0\.1|synthetic/);
});

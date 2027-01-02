import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { databaseOf } from "./support/prisma-client.mjs";
import { decideChange, saveDraft } from "../lib/admin-store.ts";
import type { LinkAnswer } from "../lib/catalog/artist-link-check.ts";
import { runArtistLinks } from "../lib/catalog/artist-link-job.ts";
import { joinArtists } from "../lib/catalog/join-artists.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { writeCanonicalSpotifyIdentity } from "../lib/catalog/spotify-identity-publication.ts";
import { db } from "./support/db.ts";
import { musicBrainzAnswer, spotifyIdOf, wikidataAnswer } from "./support/artist-link-answers.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const key = "artist-enrichment";
const prefix = `links-${randomUUID().slice(0, 8)}`;
type Sources = {
  item: string;
  musicBrainz: Parameters<typeof musicBrainzAnswer>[2];
  wikidata: Parameters<typeof wikidataAnswer>[2];
};
/** What the two sources and the linked sites answer at the moment. */
const sources = new Map<string, Sources>();
const answers = new Map<string, LinkAnswer>();
let actor: { id: string; email: string };

test.before(async () => {
  assert.equal(await db.operationalState.count({ where: { key } }), 0, "Use a fresh database");
  const email = `${prefix}@example.test`;
  actor = { email, ...(await db.user.create({ data: { email }, select: { id: true } })) };
  // Artists of other tests are not due while these tests run.
  await db.artist.updateMany({ data: { linksCheckedAt: new Date("2100-01-01") } });
});
// The append-only audit keeps the user.
test.afterEach(async () => {
  const resourceKey = { startsWith: prefix };
  await db.adminChange.deleteMany({ where: { resourceKey } });
  await db.adminDraft.deleteMany({ where: { resourceKey } });
  await db.adminResourceState.deleteMany({ where: { resourceKey } });
  await db.artist.deleteMany({ where: { slug: resourceKey } });
  await db.operationalState.deleteMany({ where: { key } });
  sources.clear();
  answers.clear();
});
test.after(async () => {
  await db.artist.updateMany({ data: { linksCheckedAt: null } });
  await db.$disconnect();
});

/** Verifies the Spotify identity of an artist, as the resolver and an approved review do. */
const linkSpotify = (artistId: string, spotifyId: string) =>
  databaseOf(db).transaction((tx) =>
    writeCanonicalSpotifyIdentity(tx, {
      artistId,
      spotifyId,
      url: `https://open.spotify.com/artist/${spotifyId}`,
      hasIdentity: false,
      identityPosition: 1,
      linkPosition: 0,
      provenance: { source: "official", url: "https://proof.example.test/", checkedAt: new Date() },
    }),
  );

async function createArtist(name: string, linked = true) {
  const musicBrainzId = randomUUID();
  const { id, slug } = await db.artist.create({
    data: {
      slug: `${prefix}-${name}`,
      name: `${prefix} ${name}`,
      aliases: [],
      genres: [],
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      identityState: "UNRESOLVED",
      identities: { create: { provider: "musicbrainz", externalId: musicBrainzId } },
    },
  });
  if (linked) await linkSpotify(id, spotifyIdOf(musicBrainzId));
  return { id, slug, musicBrainzId, item: `Q${parseInt(musicBrainzId.slice(0, 8), 16)}` };
}

const requested: string[] = [];
async function checkOnDay(
  day: number,
  options: Partial<Parameters<typeof runArtistLinks>[0]> = {},
) {
  requested.length = 0;
  const now = new Date(Date.UTC(2027, 0, 1 + day));
  const store = await claimOperationalState(databaseOf(db), key);
  try {
    return await runArtistLinks({
      database: databaseOf(db),
      store,
      fetchMusicBrainz: async (id) => {
        requested.push(id);
        const { item, musicBrainz } = sources.get(id)!;
        return musicBrainzAnswer(id, item, musicBrainz);
      },
      fetchWikidata: async (item) => {
        const [id, { wikidata }] = sources.entries().find(([, source]) => source.item === item)!;
        return wikidataAnswer(item, id, wikidata);
      },
      checkLink: async (url) => {
        requested.push(url);
        return answers.get(url) ?? "works";
      },
      pause: async () => {},
      now: () => now,
      deadline: now.getTime() + 60_000,
      longestWaitMs: 60_000,
      ...options,
    });
  } finally {
    await store.release();
  }
}

async function readLinks(artistId: string) {
  const links = await db.artistLink.findMany({
    where: { artistId, source: { not: "spotify" } },
    orderBy: { position: "asc" },
  });
  return Object.fromEntries(
    links.map(({ url, verified, automatic, withdrawnReason }) => [
      url,
      withdrawnReason ?? (verified ? (automatic ? "automatic" : "editor") : "review"),
    ]),
  );
}
const auditCount = (resourceKey: string) =>
  db.adminAuditEntry.count({ where: { action: "ARTIST_LINK_PUBLICATION", resourceKey } });

/** An editor proposes values for this artist, and the review decides about them. */
const decisionsOn =
  (resourceKey: string) => async (values: object, decision: "approve" | "reject") => {
    const resource = { resourceKind: "ARTIST" as const, resourceKey };
    const state = await db.adminResourceState.findUnique({
      where: { resourceKind_resourceKey: resource },
    });
    const draft = await saveDraft(
      { resourceKind: "artist", resourceKey, baseRevision: state?.revision ?? 0, values },
      actor,
    );
    const change = await db.adminChange.findFirstOrThrow({ where: { draftId: draft.id } });
    const outcome = await decideChange(change.id, decision, actor);
    assert.ok(!("conflict" in outcome));
  };

test("agreed links are published, follow a changed profile and leave the page when lost", async () => {
  const { id, slug, musicBrainzId, item } = await createArtist("agreed");
  const site = "https://www.agreed.example.test/";
  const source: Sources = {
    item,
    musicBrainz: [
      ["social network", "https://www.instagram.com/First/"],
      ["official homepage", "http://www.agreed.example.test/"],
      ["social network", "https://www.facebook.com/musicbrainz.page"],
    ],
    wikidata: [
      ["P856", "https://agreed.example.test/?utm_source=wikidata"],
      ["P2003", "first"],
      ["P2013", "wikidata.page"],
    ],
  };
  sources.set(musicBrainzId, source);
  // An earlier version stored other spellings for the review.
  await db.artistLink.create({
    data: {
      artistId: id,
      label: "Social profile",
      source: "musicbrainz",
      url: "https://instagram.com/First",
    },
  });
  const before = await checkOnDay(-1, { maxArtists: 0 });
  const first = await checkOnDay(0);
  assert.equal(first.changed, 1);
  assert.equal(first.withWebsite, before.withWebsite + 1);
  assert.equal(first.withSocialProfile, before.withSocialProfile + 1);
  assert.deepEqual(await readLinks(id), {
    [site]: "automatic",
    "https://www.instagram.com/first/": "automatic",
    "https://www.facebook.com/musicbrainz.page": "review",
  });
  assert.equal(
    (await db.artistLink.findFirstOrThrow({ where: { artistId: id, url: site } })).source,
    "official",
  );
  const readProof = () =>
    db.artistProvenance.findMany({
      where: { artistId: id, field: "links" },
      orderBy: { position: "asc" },
      select: { source: true, url: true },
    });
  assert.deepEqual(await readProof(), [
    { source: "musicbrainz", url: `https://musicbrainz.org/artist/${musicBrainzId}` },
    { source: "wikidata", url: `https://www.wikidata.org/wiki/${item}` },
  ]);

  // The next check is due after 14 days, and it changes nothing.
  await checkOnDay(13);
  assert.deepEqual(requested, []);
  assert.equal((await checkOnDay(14)).changed, 0);
  assert.deepEqual(requested, [musicBrainzId, site, "https://www.instagram.com/first/"]);
  assert.equal(await auditCount(slug), 1);

  source.musicBrainz[0][1] = "https://www.instagram.com/second/";
  source.wikidata[1][1] = "second";
  answers.set(site, "foreign");
  const withdrawn = await checkOnDay(28);
  assert.equal(withdrawn.withWebsite, before.withWebsite);
  assert.deepEqual(await readLinks(id), {
    [site]: "foreign",
    "https://www.instagram.com/second/": "automatic",
    "https://www.facebook.com/musicbrainz.page": "review",
  });

  // A withdrawn link is due again after one day.
  // An outage neither returns a withdrawn link nor withdraws a published one. A new link waits.
  source.wikidata[2][1] = "musicbrainz.page";
  for (const url of Object.keys(await readLinks(id))) answers.set(url, "unknown");
  await checkOnDay(29);
  assert.deepEqual(await readLinks(id), {
    [site]: "foreign",
    "https://www.instagram.com/second/": "automatic",
    "https://www.facebook.com/musicbrainz.page": "unknown",
  });

  answers.clear();
  source.wikidata.splice(1, 1);
  await checkOnDay(30);
  assert.deepEqual(await readLinks(id), {
    [site]: "automatic",
    "https://www.instagram.com/second/": "review",
    "https://www.facebook.com/musicbrainz.page": "automatic",
  });

  await checkOnDay(43);
  assert.deepEqual(requested, []);
  source.musicBrainz = [];
  await checkOnDay(44);
  assert.deepEqual(await readLinks(id), {});
  assert.deepEqual(await readProof(), []);
});

test("links of a namesake wait for the review", async () => {
  // The enrichment job stores a MusicBrainz ID after an exact name match.
  const { id, musicBrainzId, item } = await createArtist("namesake", false);
  const site = "https://namesake.example.test/";
  const instagram = "https://www.instagram.com/namesake/";
  sources.set(musicBrainzId, {
    item,
    musicBrainz: [
      ["official homepage", site],
      ["social network", instagram],
    ],
    wikidata: [
      ["P856", site],
      ["P2003", "namesake"],
    ],
  });
  await linkSpotify(id, spotifyIdOf(randomUUID()));
  await checkOnDay(0);
  assert.deepEqual(requested, [musicBrainzId]);
  assert.deepEqual(await readLinks(id), { [site]: "review", [instagram]: "review" });
});

test("a public link is checked without a verified identity too", async () => {
  const unresolved = await createArtist("unresolved", false);
  const linked = await createArtist("linked");
  await db.artistIdentity.deleteMany({ where: { artistId: linked.id, provider: "musicbrainz" } });
  const sites = [unresolved, linked].map(({ id, slug }) => ({
    artistId: id,
    label: "Official site",
    source: "official",
    url: `https://${slug}.example.test/`,
    verified: true,
  }));
  const waiting = "https://www.instagram.com/waiting/";
  await db.artistLink.createMany({
    data: [
      ...sites,
      {
        ...sites[0],
        label: "Social profile",
        source: "musicbrainz",
        url: waiting,
        verified: false,
      },
    ],
  });
  for (const { url } of sites) answers.set(url, "gone");
  const lost = await checkOnDay(0);
  assert.deepEqual([lost.checked, lost.changed], [2, 2]);
  assert.deepEqual(requested.toSorted(), sites.map(({ url }) => url).toSorted());
  assert.deepEqual(await readLinks(unresolved.id), { [sites[0].url]: "gone", [waiting]: "review" });
  assert.deepEqual(await readLinks(linked.id), { [sites[1].url]: "gone" });
  answers.clear();
  assert.equal((await checkOnDay(1)).withWebsite, lost.withWebsite + 2);
});

test("an editorial decision stays, and only a lost address leaves the page", async () => {
  const { id, slug, musicBrainzId, item } = await createArtist("decided");
  const site = "https://decided.example.test/";
  const instagram = "https://www.instagram.com/decided/";
  const facebook = "https://www.facebook.com/refused";
  const source: Sources = {
    item,
    musicBrainz: [
      ["official homepage", site],
      ["social network", instagram],
      ["social network", facebook],
    ],
    wikidata: [],
  };
  sources.set(musicBrainzId, source);
  await checkOnDay(0);
  assert.deepEqual(Object.values(await readLinks(id)), ["review", "review", "review"]);

  const decide = decisionsOn(slug);
  const proof = { sourceUrl: site, observedAt: "2026-01-01T00:00:00.000Z" };
  // The editor confirms the website that waits for the review.
  await decide({ officialUrl: site }, "approve");
  await decide({ socialProfile: { ...proof, url: instagram } }, "approve");
  await decide({ socialProfile: { ...proof, url: facebook } }, "reject");
  const decided = { [instagram]: "editor", [facebook]: "review", [site]: "editor" };
  assert.deepEqual(await readLinks(id), decided);

  source.musicBrainz[0][1] = "https://other.example.test/";
  source.musicBrainz[1][1] = "https://www.instagram.com/other/";
  source.wikidata = [
    ["P856", "https://other.example.test/"],
    ["P2003", "other"],
    ["P2013", "refused"],
  ];
  assert.equal((await checkOnDay(14)).changed, 0);
  assert.deepEqual(await readLinks(id), decided);

  answers.set(site, "gone");
  await checkOnDay(28);
  assert.deepEqual(await readLinks(id), { ...decided, [site]: "gone" });
  await assert.rejects(
    decide({ socialProfile: { ...proof, url: facebook } }, "approve"),
    /verified artist site/,
  );
  const kept = await db.artistLink.findFirstOrThrow({ where: { artistId: id, url: site } });
  assert.deepEqual([kept.verified, kept.automatic, kept.source], [true, false, "official"]);
  answers.clear();
  await checkOnDay(42);
  assert.deepEqual(await readLinks(id), decided);
});

const joinedSite = "https://joined.example.test/";
const joinedProfile = "https://www.instagram.com/joined/";
const agreedOnBoth: Sources["wikidata"] = [
  ["P856", joinedSite],
  ["P2003", "joined"],
];
/** An artist with two addresses of MusicBrainz. An editor has rejected one of them. */
async function rejectedLink(name: string, rejected: "website" | "profile") {
  const artist = await createArtist(name);
  const source: Sources = {
    item: artist.item,
    musicBrainz: [
      ["official homepage", joinedSite],
      ["social network", joinedProfile],
    ],
    wikidata: [],
  };
  sources.set(artist.musicBrainzId, source);
  await checkOnDay(0);
  const decide = decisionsOn(artist.slug);
  await decide({ officialUrl: joinedSite }, rejected === "website" ? "reject" : "approve");
  if (rejected === "profile") {
    const proof = { sourceUrl: joinedSite, observedAt: "2026-01-01T00:00:00.000Z" };
    await decide({ socialProfile: { ...proof, url: joinedProfile } }, "reject");
  }
  return { ...artist, source };
}
const joinInto = (from: string, into: string) => {
  const review = { actorLabel: actor.email, evidence: "https://proof.example.test/" };
  return joinArtists(databaseOf(db), { from, into, ...review }, true);
};
const afterJoin = {
  website: { [joinedSite]: "review", [joinedProfile]: "automatic" },
  profile: { [joinedSite]: "editor", [joinedProfile]: "review" },
};

test("a decision about a record still counts after the record was joined into another", async () => {
  for (const rejected of ["website", "profile"] as const) {
    const old = await rejectedLink(`${rejected}-old`, rejected);
    old.source.wikidata = agreedOnBoth;
    let from = old.slug;
    for (const step of ["middle", "new"]) {
      const into = await createArtist(`${rejected}-${step}`, false);
      await db.artistIdentity.deleteMany({ where: { artistId: into.id } });
      await joinInto(from, into.slug);
      await checkOnDay(1);
      assert.deepEqual(await readLinks(into.id), afterJoin[rejected]);
      from = into.slug;
    }
  }
});

test("an automatic link leaves the page if an editor rejected it on the joined record", async () => {
  for (const rejected of ["website", "profile"] as const) {
    const old = await rejectedLink(`${rejected}-old`, rejected);
    const into = await createArtist(`${rejected}-new`);
    sources.set(into.musicBrainzId, { ...old.source, item: into.item, wikidata: agreedOnBoth });
    await checkOnDay(0);
    const automatic = { [joinedSite]: "automatic", [joinedProfile]: "automatic" };
    assert.deepEqual(await readLinks(into.id), automatic);

    await db.artistIdentity.deleteMany({ where: { artistId: old.id } });
    await joinInto(old.slug, into.slug);
    for (const day of [1, 15]) {
      await checkOnDay(day);
      assert.deepEqual(await readLinks(into.id), afterJoin[rejected]);
    }
  }
});

test("a run is bounded, continues with the others and needs a linked artist", async () => {
  const names = ["one", "two", "three"];
  const artists = await Promise.all(names.map((name) => createArtist(name)));
  const unverified = await createArtist("unverified", false);
  for (const { musicBrainzId, item } of [...artists, unverified])
    sources.set(musicBrainzId, { item, musicBrainz: [], wikidata: [] });

  const first = await checkOnDay(0, { maxArtists: 2 });
  assert.deepEqual([first.checked, first.deferred], [2, 1]);
  assert.equal((await checkOnDay(0)).deferred, 0);
  for (const { id } of artists)
    assert.ok((await db.artist.findUniqueOrThrow({ where: { id } })).linksCheckedAt);
  const { linksCheckedAt } = await db.artist.findUniqueOrThrow({ where: { id: unverified.id } });
  assert.equal(linksCheckedAt, null);

  // A long wait that MusicBrainz asks for ends the run and holds the next one.
  const paused = await checkOnDay(14, {
    fetchMusicBrainz: async () => {
      throw new Error("synthetic outage", { cause: { requestedWait: 7_200_000 } });
    },
  });
  assert.deepEqual([paused.checked, paused.failed], [0, 1]);
  assert.ok(paused.deferred >= 2);
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key } });
  assert.deepEqual((payload as { enrichmentRun: object }).enrichmentRun, {
    pausedUntil: "2027-01-15T02:00:00.000Z",
  });
  await checkOnDay(14);
  assert.deepEqual(requested, []);
  const late = await checkOnDay(15, { deadline: 0 });
  assert.equal(late.checked, 0);
  assert.ok(late.deferred >= 1);
});

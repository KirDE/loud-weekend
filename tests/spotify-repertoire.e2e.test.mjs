// Reviewed rules for the songs of an artist: the profile of a repertoire and the restrictions of its tracks.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";
import test from "node:test";
import {
  activateArtistTrackPolicyMigration,
  publishArtistTrackPolicy,
} from "../lib/catalog/artist-track-policy-repository.ts";
import { festivalSpotifyArtists, selectionArtists } from "../lib/catalog/selection-artists.ts";
import {
  configureSpotifyRepertoire,
  repertoireOptions,
} from "../lib/catalog/spotify-repertoire-repository.ts";
import {
  repertoireBindingKey,
  spotifyRepertoiresForArtists,
  TRACK_POLICY_MIGRATION_KEY,
  trackPolicyKey,
} from "../lib/catalog/spotify-repertoire.ts";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { withRefusedInserts } from "./support/refused-inserts.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const database = databaseOf(db);
const stateOf = (key) => db.operationalState.findUnique({ where: { key } });
const statesAbout = (slug) => db.operationalState.count({ where: { key: { contains: slug } } });
const auditsOf = (resourceKey) => db.adminAuditEntry.count({ where: { resourceKey } });

// This is not a production cutover.
test.before(async () => {
  const key = TRACK_POLICY_MIGRATION_KEY;
  const create = { key, payload: { schemaVersion: 1, ready: true } };
  await db.operationalState.upsert({ where: { key }, create, update: {} });
});
test.after(() => db.$disconnect());

async function addArtist() {
  const slug = `synthetic-repertoire-${randomUUID()}`;
  return db.artist.create({
    data: {
      slug,
      name: slug,
      aliases: [`${slug} billing`],
      recentSetlists: [],
      freshness: {},
      identityState: "UNRESOLVED",
    },
  });
}
/** A festival with a current edition of 2027 and an archived one of 2028. Returns the announcement of an artist. */
async function addFestival(slug) {
  const { editions } = await db.festival.create({
    data: {
      slug,
      name: slug,
      country: "Synthetic",
      countryCode: "XX",
      officialUrl: "https://example.com",
      editions: {
        create: [2027, 2028].map((year) => ({
          year,
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: year === 2027 ? "CURRENT" : "ARCHIVED",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        })),
      },
    },
    include: { editions: true },
  });
  const { id: editionId } = editions.find(({ year }) => year === 2027);
  return ({ id: artistId }) =>
    db.lineupEntry.create({ data: { editionId, artistId, billing: "LINEUP", position: 0 } });
}

const [anchor, singer, duo, album] = ["a", "b", "c", "d"].map((letter) => letter.repeat(22));
const profileOf = ({ slug }, extra = {}) => ({
  schemaVersion: 1,
  key: `${slug}:v1`,
  artistSlugs: [slug],
  setlistArtist: "Anchor",
  searchArtists: [
    { id: anchor, name: "Anchor" },
    { id: singer, name: "Singer" },
    { id: duo, name: "Singer & Band" },
  ],
  anchorArtistIds: [anchor],
  collaborationArtistIds: [singer, duo],
  albumIds: [album],
  sourceUrls: [`https://open.spotify.com/album/${album}`],
  ...extra,
});
const alone = { searchArtists: [{ id: anchor, name: "Anchor" }], collaborationArtistIds: [] };
const apply = { apply: true };

for (const [name, extra] of [
  ["with collaborations", {}],
  ["of one artist", alone],
])
  test(`a repertoire ${name} is stored once after a preview`, async () => {
    const artist = await addArtist();
    const profile = profileOf(artist, extra);
    const read = async () => (await spotifyRepertoiresForArtists(database, [artist]))[artist.slug];
    const preview = await configureSpotifyRepertoire(database, profile);
    assert.deepEqual([preview.apply, preview.existing], [false, false]);
    assert.equal(await statesAbout(artist.slug), 0);
    await configureSpotifyRepertoire(database, profile, apply);
    assert.deepEqual(await read(), profile);
    const audit = await stateOf(`spotify-repertoire-audit:${profile.key}`);
    assert.equal(audit.payload.providerWrites, 0);
    const repeated = await configureSpotifyRepertoire(database, profile, apply);
    assert.equal(repeated.existing, true);
    assert.equal(await statesAbout(artist.slug), 3);
    assert.deepEqual(await stateOf(audit.key), audit);
    assert.deepEqual(await db.artist.findUnique({ where: { id: artist.id } }), artist);
  });

test("a stored repertoire is not overwritten, and its artists must exist", async () => {
  const artist = await addArtist();
  const profile = profileOf(artist);
  await configureSpotifyRepertoire(database, profile, apply);
  for (const [change, reason] of [
    [{ setlistArtist: "Different" }, /Existing profile differs/],
    [{ key: `${artist.slug}:v2` }, /different repertoire binding/],
    [{ artistSlugs: [`nonexistent-${randomUUID()}`] }, /must already exist/],
  ])
    await assert.rejects(
      configureSpotifyRepertoire(database, { ...profile, ...change }, apply),
      reason,
    );
  assert.equal(await statesAbout(artist.slug), 3);
});

test("a repertoire for one edition needs the announced artist and stays in that edition", async () => {
  const artist = await addArtist();
  const { slug } = artist;
  const announce = await addFestival(slug);
  const profile = profileOf(artist);
  const edition = { festivalSlug: slug, editionYear: 2027 };
  const configure = (scope) =>
    configureSpotifyRepertoire(database, profile, { edition: scope, apply: true });
  await assert.rejects(configure(edition), /announced acts/);
  await announce(artist);
  await assert.rejects(configure({ ...edition, editionYear: 2028 }), /announced acts/);
  assert.equal(await statesAbout(slug), 0);
  assert.deepEqual((await configure(edition)).edition, edition);
  await configure(edition);
  assert.equal(await statesAbout(slug), 3);
  const audit = await stateOf(`spotify-repertoire-edition-audit:${slug}:2027:${profile.key}`);
  assert.deepEqual(audit.payload.edition, edition);

  const profiles = async (scope) =>
    (await festivalSpotifyArtists(database, [slug], scope)).spotifyRepertoireProfiles;
  assert.deepEqual(await profiles(edition), { [slug]: profile });
  for (const scope of [
    undefined,
    { ...edition, editionYear: 2028 },
    { ...edition, festivalSlug: "other" },
  ])
    assert.deepEqual(await profiles(scope), {});
  // A corrupted binding rejects the discovery instead of falling back to a fuzzy search.
  await db.operationalState.update({
    where: { key: repertoireBindingKey(slug, edition) },
    data: { payload: { profileKey: "nonexistent:v1" } },
  });
  await assert.rejects(profiles(edition), /Missing or mismatched/);
});

test("the command line needs both parts of an edition, each once", () => {
  const scope = ["--festival", "synthetic", "--year", "2027"];
  const edition = { festivalSlug: "synthetic", editionYear: 2027 };
  assert.deepEqual(repertoireOptions(["--apply", ...scope]), { edition, apply: true });
  assert.deepEqual(repertoireOptions([]), { edition: undefined, apply: false });
  for (const args of [
    scope.slice(0, 2),
    scope.slice(2),
    scope.slice(0, 3),
    [...scope, "--year", "2027"],
    ["--unknown"],
  ])
    assert.throws(() => repertoireOptions(args));
});

test("the script reads the profile from its input", async () => {
  const artist = await addArtist();
  const child = spawn(process.execPath, ["scripts/configure-spotify-repertoire.ts"]);
  child.stdin.end(JSON.stringify(profileOf(artist)));
  const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr)]);
  assert.ok(stdout, stderr);
  const { apply: applied, artists } = JSON.parse(stdout);
  assert.deepEqual([applied, artists.map(({ id }) => id)], [false, [artist.id]]);
});

const policy = {
  schemaVersion: 1,
  excluded: true,
  reviewedOriginal: false,
  strictPrimary: true,
  blockedPrimaryNames: [],
  blockedVersionHints: [],
};
const review = {
  actorLabel: "test",
  evidence: "Synthetic verification",
  sourceUrls: ["https://example.test/evidence"],
};
const refusedAudit = (step) => withRefusedInserts(db, "AdminAuditEntry", step);

test("a track rule is stored with its audit or not at all, and never overwritten", async () => {
  const artist = await addArtist();
  const { slug } = artist;
  const input = { slug, policy, ...review };
  const publish = (change) => publishArtistTrackPolicy(database, { ...input, ...change }, true);
  const stored = () => stateOf(trackPolicyKey(slug));
  assert.equal((await publishArtistTrackPolicy(database, input)).applied, false);
  await assert.rejects(refusedAudit(publish));
  assert.deepEqual([await stored(), await auditsOf(slug)], [null, 0]);

  assert.equal((await publish()).applied, true);
  const rule = await stored();
  assert.deepEqual([rule.payload, await auditsOf(slug)], [policy, 1]);
  assert.equal((await publish()).existing, true);
  await assert.rejects(publish({ policy: { ...policy, excluded: false } }), /conflict/);
  assert.deepEqual([await stored(), await auditsOf(slug)], [rule, 1]);

  const [selected] = await selectionArtists(database, [`${slug} billing`]);
  assert.deepEqual(selected.trackPolicy, policy);
  const { spotifyTrackPolicies } = await festivalSpotifyArtists(database, [slug]);
  assert.deepEqual(spotifyTrackPolicies[slug], policy);
  assert.deepEqual(await db.artist.findUnique({ where: { id: artist.id } }), artist);
});

test("a track rule for one edition needs the announced artist", async () => {
  const artist = await addArtist();
  const { slug } = artist;
  const announce = await addFestival(slug);
  const edition = { festivalSlug: slug, editionYear: 2027 };
  const publish = () =>
    publishArtistTrackPolicy(database, { slug, policy, edition, ...review }, true);
  await assert.rejects(publish(), /current edition/);
  assert.equal(await statesAbout(slug), 0);
  await announce(artist);
  assert.equal((await publish()).key, trackPolicyKey(slug, edition));
  const policies = async (scope) =>
    (await festivalSpotifyArtists(database, [slug], scope)).spotifyTrackPolicies;
  assert.deepEqual([await policies(edition), await policies()], [{ [slug]: policy }, {}]);
});

test("the discovery waits for the reviewed track rules, which are activated once", async () => {
  const { slug } = await addArtist();
  const key = TRACK_POLICY_MIGRATION_KEY;
  await db.operationalState.deleteMany({ where: { key } });
  const activate = (apply = true) =>
    activateArtistTrackPolicyMigration(
      database,
      { ...review, requiredPolicies: [{ key: trackPolicyKey(slug), policy }] },
      apply,
    );
  await assert.rejects(festivalSpotifyArtists(database, [slug]), /has not been verified/);
  const audits = await auditsOf(key);
  await assert.rejects(activate(), /missing or conflicting/);
  await publishArtistTrackPolicy(database, { slug, policy, ...review }, true);
  await assert.rejects(refusedAudit(activate));
  assert.equal((await activate(false)).applied, false);
  assert.equal(await stateOf(key), null);
  assert.equal((await activate()).applied, true);
  assert.equal((await activate()).applied, false);
  assert.equal(await auditsOf(key), audits + 1);
  const { spotifyTrackPolicies } = await festivalSpotifyArtists(database, ["Unknown"]);
  assert.deepEqual(spotifyTrackPolicies, {});
});

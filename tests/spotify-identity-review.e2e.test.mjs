import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import { db } from "./support/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { adminClient, callRoute, operatorClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.SPOTIFY_CLIENT_ID = "integration-spotify-client";
process.env.SPOTIFY_CLIENT_SECRET = "integration-spotify-secret";

/** What Spotify knows: the type and the name for each ID. */
const provider = new Map();
globalThis.fetch = async (resource) => {
  const url = new URL(resource);
  if (url.href === "https://accounts.spotify.com/api/token")
    return Response.json({ access_token: "access-token", expires_in: 3600 });
  assert.equal(url.origin, "https://api.spotify.com");
  const id = url.pathname.replace("/v1/artists/", "");
  const known = provider.get(id);
  return Response.json({ id, ...known }, { status: known ? 200 : 404 });
};

// Loads the handlers, so that this time does not count for the first test.
await callRoute("/api/admin/changes/missing");
await callRoute("/api/admin/importer-recipes");

const sourceUrl = "https://festival.example.test/lineup-2027";
let operator;
let source;
let position = 0;
test.before(async () => {
  operator = await operatorClient();
  const festival = await db.festival.create({
    data: {
      slug: `spotify-review-${randomUUID()}`,
      name: "Spotify Review Fixture",
      country: "Germany",
      countryCode: "DE",
      officialUrl: sourceUrl,
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-07-01"),
          endDate: new Date("2027-07-03"),
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  source = await db.festivalSource.create({
    data: {
      url: sourceUrl,
      festivalSlug: festival.slug,
      festivalId: festival.id,
      editionId: festival.editions[0].id,
      editionYear: 2027,
      refreshPolicy: "weekly",
      strategies: ["html_fallback"],
      enabled: true,
    },
  });
});
test.after(() => db.$disconnect());

const website = ["artistWebsite", "https://artist-one.example.test/", "html:a.music"];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** An artist of the line-up, known on YouTube, and the draft that proves its Spotify profile. */
async function unresolvedArtist({ route: [kind, url, locator] = website, type = "artist" } = {}) {
  const key = randomUUID();
  const name = `Reviewed Spotify ${key.slice(0, 8)}`;
  const artist = await db.artist.create({
    data: {
      slug: `reviewed-spotify-${key}`,
      name,
      biography: "Existing artist biography",
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
      appearances: {
        create: { editionId: source.editionId, billing: "LINEUP", position: (position += 1) },
      },
      identities: { create: { provider: "youtube", externalId: `legacy-video-${key}` } },
      links: {
        create: {
          label: "YouTube",
          url: `https://www.youtube.com/@${key}`,
          source: "youtube",
          verified: true,
        },
      },
    },
    include: { identities: true, links: true },
  });
  const spotifyId = randomBytes(11).toString("hex");
  provider.set(spotifyId, { type, name });
  const observedAt = new Date(Date.now() - 1000).toISOString();
  const proof = {
    version: 1,
    artistId: artist.id,
    spotifyId,
    festivalCard: {
      sourceId: source.id,
      editionId: source.editionId,
      url: sourceUrl,
      contentSha256: sha256(`festival-${key}`),
      observedAt,
      billingText: name,
      linkedUrl: url,
    },
    firstParty: {
      kind,
      url,
      spotifyUrl: `https://open.spotify.com/artist/${spotifyId}`,
      contentSha256: sha256(`first-party-${key}`),
      observedAt,
      locator,
    },
  };
  return { artist, proof };
}

const save = ({ artist, proof }, by = operator) =>
  by.json("/api/admin", "POST", {
    resourceKind: "artist",
    resourceKey: artist.slug,
    baseRevision: 0,
    values: { spotifyIdentity: proof },
  });
async function stage(fixture) {
  const response = await save(fixture);
  assert.equal(response.status, 201, await response.clone().text());
  const { id } = await response.json();
  return db.adminChange.findFirstOrThrow({ where: { draftId: id } });
}
const approve = ({ id }, by = operator) =>
  by.json(`/api/admin/changes/${id}`, "POST", { decision: "approve" });
const spotifyRows = async (artistId) => [
  await db.artistIdentity.count({ where: { artistId, provider: "spotify" } }),
  await db.artistLink.count({ where: { artistId, source: "spotify" } }),
  await db.artistProvenance.count({ where: { artistId } }),
];
const sideEffects = () =>
  Promise.all([
    db.catalogPublication.count(),
    db.catalogPlaylistRefresh.count(),
    db.festivalPlaylist.count(),
    db.notificationEvent.count(),
    db.notificationDelivery.count(),
  ]);

for (const route of [
  website,
  ["artistWebsite", "https://artist-two.example.test/en", "html:footer .spotify"],
  ["artistLinktree", "https://linktr.ee/artist-three", "props.pageProps.account.socialLinks.3.url"],
  [
    "festivalCardYouTube",
    "https://www.youtube.com/watch?v=6JaAFgLYspA",
    "videoDetails.shortDescription",
  ],
])
  test(`an identity proven by ${route[2]} is added once and keeps the other data`, async () => {
    const before = await sideEffects();
    const fixture = await unresolvedArtist({ route });
    const { artist, proof } = fixture;
    const change = await stage(fixture);
    const evidence = change.sourceEvidence;
    assert.deepEqual(
      [evidence.proof.provider.id, evidence.proof.provider.type],
      [proof.spotifyId, "artist"],
    );
    assert.equal(evidence.proof.firstParty.contentSha256, proof.firstParty.contentSha256);
    assert.match(evidence.proofSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(await spotifyRows(artist.id), [0, 0, 0]);

    const approved = await approve(change);
    assert.equal(approved.status, 200, await approved.clone().text());
    const { auditId } = await approved.json();
    const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: auditId } });
    assert.deepEqual([audit.action, audit.actorId], ["CHANGE_APPROVED", OPERATOR_ID]);
    assert.equal(audit.evidence.proofSha256, evidence.proofSha256);
    const replay = await approve(change);
    assert.equal((await replay.json()).auditId, auditId);

    const stored = await db.artist.findUniqueOrThrow({
      where: { id: artist.id },
      include: { identities: true, links: true, provenance: true },
    });
    assert.equal(stored.identityState, "LINKED");
    assert.equal(stored.biography, artist.biography);
    const of = (rows, name) => rows.filter((row) => (row.provider ?? row.source) === name);
    assert.deepEqual(of(stored.identities, "youtube"), artist.identities);
    assert.deepEqual(of(stored.links, "youtube"), artist.links);
    const [identity, ...otherIdentities] = of(stored.identities, "spotify");
    const [link, ...otherLinks] = of(stored.links, "spotify");
    assert.deepEqual([otherIdentities, otherLinks], [[], []]);
    assert.equal(identity.externalId, proof.spotifyId);
    assert.deepEqual([link.url, link.verified], [proof.firstParty.spotifyUrl, true]);
    assert.deepEqual(
      stored.provenance.map(({ field, url }) => [field, url]),
      [["spotifyIdentity", proof.firstParty.url]],
    );
    const command = { operation: "identities", artistIds: [artist.id] };
    const known = await operator.json("/api/admin/importer-recipes", "POST", command);
    assert.deepEqual(
      (await known.json()).map(({ id }) => id),
      [artist.id],
    );
    assert.deepEqual(await sideEffects(), before);
  });

test("an editor can neither propose nor approve an identity", async () => {
  const { client: editor } = await adminClient("EDITOR");
  const fixture = await unresolvedArtist();
  assert.equal((await save(fixture, editor)).status, 403);
  assert.equal((await approve(await stage(fixture), editor)).status, 403);
  assert.deepEqual(await spotifyRows(fixture.artist.id), [0, 0, 0]);
});

for (const [name, change, options] of [
  ["an old observation", (proof) => (proof.festivalCard.observedAt = "2020-01-01T00:00:00.000Z")],
  [
    "a link to another profile",
    (proof) => (proof.firstParty.spotifyUrl = `https://open.spotify.com/artist/${"x".repeat(22)}`),
  ],
  ["an ID that is not an artist", () => {}, { type: "track" }],
])
  test(`${name} proves no identity`, async () => {
    const fixture = await unresolvedArtist(options);
    change(fixture.proof);
    const refused = await save(fixture);
    assert.ok(refused.status >= 400 && refused.status < 500, String(refused.status));
    const where = { resourceKey: fixture.artist.slug };
    assert.equal(await db.adminChange.count({ where }), 0);
  });

test("an identity that another artist gets during the review stays there", async () => {
  const fixture = await unresolvedArtist();
  const other = await unresolvedArtist();
  const change = await stage(fixture);
  const externalId = fixture.proof.spotifyId;
  await db.artistIdentity.create({
    data: { artistId: other.artist.id, provider: "spotify", externalId },
  });
  assert.equal((await approve(change)).status, 409);
  assert.deepEqual(await spotifyRows(fixture.artist.id), [0, 0, 0]);
});

test("a change that differs from its audited draft is not approved", async () => {
  const fixture = await unresolvedArtist();
  const change = await stage(fixture);
  const beforeValue = { ...change.beforeValue, previousProof: { unexpected: true } };
  await db.adminChange.update({ where: { id: change.id }, data: { beforeValue } });
  const refused = await approve(change);
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /draft audit/i);
  assert.deepEqual(await spotifyRows(fixture.artist.id), [0, 0, 0]);
});

test("an approval whose audit cannot be stored changes nothing and can be repeated", async (t) => {
  const fixture = await unresolvedArtist();
  const change = await stage(fixture);
  const constraint = 'ALTER TABLE "AdminAuditEntry"';
  await db.$executeRawUnsafe(
    `${constraint} ADD CONSTRAINT "refused_approval"
     CHECK (action <> 'CHANGE_APPROVED' OR "resourceKey" <> '${fixture.artist.slug}')`,
  );
  const log = t.mock.method(console, "error", () => {});
  const refused = await approve(change);
  await db.$executeRawUnsafe(`${constraint} DROP CONSTRAINT "refused_approval"`);
  assert.equal(refused.status, 500);
  const [[message, { operation }]] = log.mock.calls.map((call) => call.arguments);
  assert.deepEqual([message, operation], ["admin_request_failed", "change.decide"]);
  assert.deepEqual(await spotifyRows(fixture.artist.id), [0, 0, 0]);
  const { status } = await db.adminChange.findUniqueOrThrow({ where: { id: change.id } });
  assert.equal(status, "PENDING");
  assert.equal((await approve(change)).status, 200);
});

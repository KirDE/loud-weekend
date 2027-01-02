import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { festivalPlaylists } from "../components/FestivalPlaylistActions.tsx";
import { readArtistPage } from "../lib/artist-page.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { database } from "../lib/database.ts";
import { db } from "./support/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { adminClient, SiteClient } from "./support/site-client.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
let admin;
let adminUser;
/** Every artist of this file plays here. Without an appearance an artist has no page. */
let stageEdition;
test.before(async () => {
  ({ client: admin, user: adminUser } = await adminClient());
  stageEdition = (await addFestival()).edition;
});
test.after(() => db.$disconnect());

const save = (resourceKind, resourceKey, baseRevision, values, by = admin) =>
  by.json("/api/admin", "POST", { resourceKind, resourceKey, baseRevision, values });
const decide = (change, decision = "approve", by = admin) =>
  by.json(`/api/admin/changes/${change.id}`, "POST", { decision });
/** Stores a draft and returns it with its changes by field. */
async function propose(...values) {
  const response = await save(...values);
  assert.equal(response.status, 201, await response.clone().text());
  return withChanges(await response.json());
}
async function withChanges(draft) {
  const changes = await db.adminChange.findMany({ where: { draftId: draft.id } });
  return { ...draft, changes: Object.fromEntries(changes.map((item) => [item.field, item])) };
}
async function approved(change) {
  const response = await decide(change);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
const draftStatus = async ({ id }) =>
  (await db.adminDraft.findUniqueOrThrow({ where: { id } })).status;
const conflictAudits = ({ id }) =>
  db.adminAuditEntry.findMany({
    where: { action: "CHANGE_CONFLICT", metadata: { path: ["changeId"], equals: id } },
  });

/** The approval of a change is refused, because the catalogue is not the one that the editor saw. */
async function assertCanonicalConflict(change) {
  const response = await decide(change);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).status, "CONFLICT");
  const stored = await db.adminChange.findUniqueOrThrow({ where: { id: change.id } });
  assert.equal(stored.status, "CONFLICT");
  assert.equal(stored.decidedById, adminUser.id);
  assert.ok(stored.decidedAt);
  const audits = await conflictAudits(change);
  assert.deepEqual(
    audits.map(({ metadata }) => metadata.reason),
    ["CANONICAL_STATE_CHANGED"],
  );
}

async function addFestival() {
  const slug = `corrected-${randomUUID()}`;
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Corrected Festival",
      country: "Germany",
      countryCode: "DE",
      city: "Wacken",
      officialUrl: `https://${slug}.example.test/`,
      genres: ["metal"],
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-07-28"),
          endDate: new Date("2027-07-31"),
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          ticketsUrl: "https://tickets.example.test/integration",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = festival.editions;
  const shown = async () => {
    const { festivals, playlists } = await readCatalog({ database });
    return { ...festivals.find((item) => item.slug === slug), playlist: playlists[slug] };
  };
  return { slug, festival, edition, shown };
}

const officialUrl = "https://artist.example.test/";
let artists = 0;
async function addArtist(data) {
  artists += 1;
  const slug = `corrected-artist-${randomUUID()}`;
  const artist = await db.artist.create({
    data: {
      slug,
      name: `Corrected Artist ${slug.slice(-12)}`,
      identityState: "UNRESOLVED",
      recentSetlists: [],
      freshness: {},
      appearances: { create: { editionId: stageEdition.id, billing: "LINEUP", position: artists } },
      ...data,
    },
  });
  const read = () =>
    db.artist.findUniqueOrThrow({
      where: { slug },
      include: { links: true, provenance: true },
    });
  return { artist, slug, read, renamed: `${artist.name} Revised` };
}
const revision = async (resourceKind, resourceKey) =>
  (
    await db.adminResourceState.findUnique({
      where: { resourceKind_resourceKey: { resourceKind, resourceKey } },
    })
  )?.revision ?? 0;

test("a draft with unreadable values or from a foreign page stores nothing", async () => {
  const { slug } = await addFestival();
  const before = [await db.adminDraft.count(), await db.adminAuditEntry.count()];
  const malformed = await save("festival", slug, 0, ["not a field map"]);
  assert.equal(malformed.status, 422);
  assert.deepEqual(await malformed.json(), { error: "Invalid draft", code: "invalid_values" });
  const draft = {
    resourceKind: "festival",
    resourceKey: slug,
    baseRevision: 0,
    values: { city: "x" },
  };
  const foreign = { origin: "https://foreign.example" };
  assert.equal((await admin.json("/api/admin", "POST", draft, foreign)).status, 403);
  assert.deepEqual([await db.adminDraft.count(), await db.adminAuditEntry.count()], before);
  assert.equal(await db.adminChange.count({ where: { resourceKey: slug } }), 0);
});

test("only the approved fields of a festival are published, and an old base is refused", async () => {
  const { slug, shown } = await addFestival();
  const { id } = await propose("festival", slug, 0, { city: "Preview", status: "confirmed" });
  const values = { city: "Preview", status: "confirmed", country: "DE" };
  const updated = await admin.json(`/api/admin/drafts/${id}`, "PATCH", { values });
  assert.equal(updated.status, 200);
  const { changes } = await withChanges({ id });
  assert.deepEqual(Object.keys(changes).sort(), ["city", "country", "status"]);
  await approved(changes.city);
  assert.equal((await save("festival", slug, 0, { city: "stale" })).status, 409);
  assert.equal((await decide(changes.status, "reject")).status, 200);
  const where = { resourceKind_resourceKey: { resourceKind: "FESTIVAL", resourceKey: slug } };
  const state = await db.adminResourceState.findUniqueOrThrow({ where });
  assert.deepEqual(state.values, { city: "Preview" });
  assert.equal((await shown()).city, "Preview");
  const publication = { where: { sourceId: `admin:${changes.city.id}` } };
  assert.ok(await db.catalogPublication.findUnique(publication));
});

test("an approved headliner joins the line-up and queues the playlist once", async () => {
  const { slug, shown } = await addFestival();
  const { changes } = await propose("festival", slug, 0, { headliners: "Corrected Headliner" });
  await approved(changes.headliners);
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { sourceId: `admin:${changes.headliners.id}` },
    include: { playlistRefresh: true },
  });
  assert.equal(publication.lineupChanged, true);
  assert.equal(publication.playlistRefresh.status, "PENDING");
  assert.deepEqual((await shown()).headliners, ["Corrected Headliner"]);
});

test("a new artist name reaches the page and the timetable, and the old one stays an alias", async () => {
  const { edition, shown } = await addFestival();
  const { artist, slug, renamed, read } = await addArtist({
    appearances: { create: { editionId: edition.id, billing: "LINEUP", position: 0 } },
  });
  const performance = {
    editionId: edition.id,
    date: new Date("2027-07-28"),
    stage: "Main",
    artistName: artist.name,
  };
  await db.timetablePerformance.createMany({
    data: [
      { ...performance, start: "12:00", artistId: artist.id },
      { ...performance, start: "18:00" },
    ],
  });
  const { changes } = await propose("artist", slug, 0, { canonicalName: renamed, officialUrl });
  assert.equal(changes.canonicalName.beforeValue, artist.name);
  assert.equal(changes.officialUrl.beforeValue, null);
  for (const change of [changes.canonicalName, changes.officialUrl])
    assert.equal((await approved(change)).artistPublication, "published");
  const stored = await read();
  assert.equal(stored.id, artist.id);
  assert.ok(stored.aliases.includes(artist.name));
  assert.deepEqual([stored.links[0].url, stored.provenance[0].url], [officialUrl, officialUrl]);
  const page = await readArtistPage(slug);
  assert.equal(page.artist.name, renamed);
  const { timetable } = await shown();
  assert.deepEqual(
    timetable.map((item) => item.artist),
    [renamed, renamed],
  );
  const original = { editionId: edition.id, artistName: artist.name };
  assert.equal(await db.timetablePerformance.count({ where: original }), 2);

  const same = await propose("artist", slug, 2, { officialUrl });
  assert.equal((await approved(same.changes.officialUrl)).artistPublication, "unchanged");
  assert.equal((await read()).provenance.length, 1);
});

test("a change of the artist outside the review is not overwritten", async () => {
  const { slug, renamed, read } = await addArtist();
  const draft = await propose("artist", slug, 0, { canonicalName: renamed, officialUrl });
  await db.artist.update({ where: { slug }, data: { name: "Independent Edit" } });
  await assertCanonicalConflict(draft.changes.canonicalName);
  assert.equal(await draftStatus(draft), "QUEUED");
  assert.equal((await decide(draft.changes.officialUrl, "reject")).status, 200);
  assert.equal(await draftStatus(draft), "CONFLICT");
  assert.equal(await revision("ARTIST", slug), 0);
  assert.equal((await read()).name, "Independent Edit");
});

test("a name that another artist takes during the review stays with that artist", async () => {
  const { artist, slug, renamed, read } = await addArtist();
  const draft = await propose("artist", slug, 0, { canonicalName: renamed });
  const other = await addArtist({ aliases: [renamed] });
  await assertCanonicalConflict(draft.changes.canonicalName);
  assert.equal(await draftStatus(draft), "CONFLICT");
  assert.equal(await revision("ARTIST", slug), 0);
  assert.equal((await read()).name, artist.name);
  assert.deepEqual((await other.read()).aliases, [renamed]);
  const late = await save("artist", slug, 0, { canonicalName: renamed });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error, "The name belongs to another artist identity");
});

test("an address that a provider link takes during the review stays with that link", async () => {
  const { artist, slug, read } = await addArtist();
  const draft = await propose("artist", slug, 0, { officialUrl });
  const link = await db.artistLink.create({
    data: {
      artistId: artist.id,
      label: "Provider profile",
      source: "provider",
      url: officialUrl,
      verified: true,
    },
  });
  await assertCanonicalConflict(draft.changes.officialUrl);
  assert.equal(await draftStatus(draft), "CONFLICT");
  assert.equal(await revision("ARTIST", slug), 0);
  const { links, provenance } = await read();
  assert.deepEqual([links, provenance], [[link], []]);
  const late = await save("artist", slug, 0, { officialUrl });
  assert.equal(late.status, 409);
  const { error } = await late.json();
  assert.equal(error, "This URL already belongs to a different artist link");
});

/** An artist whose official site an editor has approved. */
async function artistWithSite() {
  const fixture = await addArtist();
  const { changes } = await propose("artist", fixture.slug, 0, { officialUrl });
  await approved(changes.officialUrl);
  const [site] = (await fixture.read()).links;
  return { ...fixture, site };
}

test("a social profile needs a proof on the official site, also at the approval", async () => {
  const { artist, slug, site, read } = await artistWithSite();
  const url = "https://www.instagram.com/synthetic-artist/";
  const sourceUrl = "https://artist.example.test/official-links/";
  const proof = { url, sourceUrl, observedAt: "2026-01-01T00:00:00Z" };
  const { id } = await db.artistLink.create({
    data: { artistId: artist.id, url, label: "Social profile", source: "musicbrainz", position: 1 },
  });
  const verified = async () => (await read()).links.find((link) => link.id === id).verified;
  for (const wrong of [
    { sourceUrl: "https://other.example.test/" },
    { sourceUrl: `${sourceUrl}?secret=test` },
    { url: `${url}wrong-identity` },
  ]) {
    const refused = await save("artist", slug, 1, { socialProfile: { ...proof, ...wrong } });
    assert.equal(refused.status, 422);
  }
  const { changes } = await propose("artist", slug, 1, { socialProfile: proof });
  const moveSite = (address) =>
    db.artistLink.update({ where: { id: site.id }, data: { url: address } });
  await moveSite("https://artist.example.test/new/");
  assert.equal((await decide(changes.socialProfile)).status, 409);
  assert.equal(await verified(), false);
  await moveSite(officialUrl);
  assert.equal((await approved(changes.socialProfile)).artistPublication, "published");
  assert.equal(await verified(), true);
  const { provenance } = await read();
  const { checkedAt } = provenance.find((item) => item.url === sourceUrl);
  assert.equal(checkedAt.toISOString(), "2026-01-01T00:00:00.000Z");
  const audit = { action: "CHANGE_APPROVED", resourceKey: slug };
  const afterValue = { path: ["sourceUrl"], equals: sourceUrl };
  assert.equal(await db.adminAuditEntry.count({ where: { ...audit, afterValue } }), 1);
  const page = await readArtistPage(slug);
  assert.ok(page.artist.links.some((link) => link.url === url));
});

const biography = {
  text: "The integration fixture blends two guitar styles.",
  sourceUrl: "https://artist.example.test/biography/",
  observedAt: "2026-01-02T00:00:00Z",
};

test("a biography needs the official site and a real observation date", async () => {
  const { slug, read } = await artistWithSite();
  const attempt = async (wrong, by) =>
    (await save("artist", slug, 1, { biography: { ...biography, ...wrong } }, by)).status;
  assert.equal(await attempt({}, new SiteClient()), 403);
  assert.equal(await attempt({ sourceUrl: "https://unrelated.example.test/" }), 422);
  assert.equal(await attempt({ observedAt: "2099-01-01T00:00:00Z" }), 422);
  assert.equal((await read()).biography, null);
});

test("an approved biography replaces nothing that was reviewed meanwhile", async () => {
  const { slug, read } = await artistWithSite();
  const { changes } = await propose("artist", slug, 1, { biography });
  const setBiography = (text) => db.artist.update({ where: { slug }, data: { biography: text } });
  await setBiography("Previously reviewed biography");
  assert.equal((await decide(changes.biography)).status, 409);
  assert.equal((await read()).biography, "Previously reviewed biography");
  await setBiography(null);
  assert.equal((await approved(changes.biography)).artistPublication, "published");
  const { artist } = await readArtistPage(slug);
  assert.equal(artist.biography, biography.text);

  const older = { ...biography, text: "Stale edit", observedAt: "2026-01-01T00:00:00Z" };
  assert.equal((await save("artist", slug, 2, { biography: older })).status, 422);
  const same = await propose("artist", slug, 2, { biography });
  assert.equal((await approved(same.changes.biography)).artistPublication, "unchanged");
  const { provenance } = await read();
  assert.equal(provenance.filter(({ field }) => field === "biography").length, 1);
});

test("a rejected name leaves room for a correction, and the correction wins over a rival", async () => {
  const { artist, slug, read, renamed } = await addArtist();
  const rejected = await propose("artist", slug, 0, { canonicalName: `${renamed} Badly` });
  assert.equal((await decide(rejected.changes.canonicalName, "reject")).status, 200);
  assert.equal((await read()).name, artist.name);
  const correction = await propose("artist", slug, 0, { canonicalName: renamed });
  const rival = await propose("artist", slug, 0, {
    canonicalName: `${renamed} Otherwise`,
    officialUrl: "https://competing.example.test/",
  });
  assert.ok(rejected.revision < correction.revision && correction.revision < rival.revision);
  await approved(correction.changes.canonicalName);
  const lost = rival.changes.canonicalName;
  const answer = await decide(lost);
  assert.equal(answer.status, 409);
  assert.equal((await answer.json()).status, "CONFLICT");
  assert.equal(await draftStatus(rival), "QUEUED");
  assert.equal((await decide(rival.changes.officialUrl, "reject")).status, 200);
  assert.equal(await draftStatus(rival), "CONFLICT");
  assert.equal((await decide(lost)).status, 409);
  const audits = await conflictAudits(lost);
  assert.deepEqual(
    audits.map(({ metadata }) => metadata),
    [{ changeId: lost.id, baseRevision: 0, currentRevision: 1 }],
  );
  assert.equal(await draftStatus(rejected), "REJECTED");
  assert.equal((await read()).name, renamed);
});

for (const order of [
  ["approve", "reject"],
  ["reject", "approve"],
])
  test(`a draft is partly applied after ${order.join(" and ")}`, async () => {
    const { slug, renamed, read } = await addArtist();
    const draft = await propose("artist", slug, 0, { canonicalName: renamed, officialUrl });
    const fields = { approve: "canonicalName", reject: "officialUrl" };
    const states = [];
    for (const decision of order) {
      assert.equal((await decide(draft.changes[fields[decision]], decision)).status, 200);
      states.push(await draftStatus(draft));
    }
    assert.deepEqual(states, ["QUEUED", "PARTIALLY_APPLIED"]);
    const { name, links } = await read();
    assert.deepEqual([name, links], [renamed, []]);
  });

test("an approved logo is served until it is removed, and a stale approval changes nothing", async () => {
  const { slug, festival } = await addFestival();
  const background = `#${randomUUID().slice(0, 6)}`;
  const create = { width: 2, height: 2, channels: 3, background };
  const bytes = await sharp({ create }).png().toBuffer();
  const logoAssetHash = createHash("sha256").update(bytes).digest("hex");
  await db.assetBlob.create({
    data: { sha256: logoAssetHash, mimeType: "image/png", sizeBytes: bytes.length, bytes },
  });
  const logo = () => new SiteClient().json(`/api/logos/${slug}.png/`);
  assert.equal((await save("asset", slug, 0, { logoUrl: officialUrl })).status, 422);
  const first = await propose("asset", slug, 0, { logoAssetHash });
  assert.equal((await logo()).status, 404);
  assert.equal((await approved(first.changes.logoAssetHash)).logoPublication, "published");
  const served = await logo();
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("etag"), `"${logoAssetHash}"`);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), bytes);

  const same = await propose("asset", slug, 1, { logoAssetHash });
  assert.equal((await approved(same.changes.logoAssetHash)).logoPublication, "unchanged");
  const stale = await propose("asset", slug, 2, { logoAssetHash });
  await db.festivalLogo.delete({ where: { festivalId: festival.id } });
  await assertCanonicalConflict(stale.changes.logoAssetHash);
  assert.equal((await logo()).status, 404);
  assert.equal(await draftStatus(stale), "CONFLICT");
});

const playlistUrl = () =>
  `https://open.spotify.com/playlist/${randomUUID().replaceAll("-", "").slice(0, 22)}`;

/** A festival with a playlist that the provider worker manages. */
async function festivalWithPlaylist() {
  const fixture = await addFestival();
  const [managed, reviewed, other] = [playlistUrl(), playlistUrl(), playlistUrl()];
  const binding = { editionId: fixture.edition.id, provider: "spotify" };
  await db.festivalPlaylist.create({
    data: { ...binding, url: managed, artistCount: 3, trackCount: 7 },
  });
  const key = `${fixture.slug}:2027:spotify`;
  const shownUrl = async () => {
    const { playlist, ...item } = await fixture.shown();
    return festivalPlaylists(item, playlist).find(({ key }) => key === "spotify")?.href;
  };
  const urls = { managed, reviewed, other };
  return { ...fixture, ...urls, key, binding: { editionId_provider: binding }, shownUrl };
}

test("a reviewed playlist is shown instead of the managed one until it is removed", async () => {
  const { key, edition, binding, managed, reviewed, other, shownUrl } =
    await festivalWithPlaylist();
  const jobs = await db.catalogPlaylistRefresh.count();
  const { id } = await propose("playlist", key, 0, { url: other });
  const values = { url: reviewed };
  const updated = await admin.json(`/api/admin/drafts/${id}`, "PATCH", { values });
  assert.equal(updated.status, 200);
  const { changes } = await withChanges({ id });
  const evidence = { kind: "playlist-draft", editionId: edition.id, draftId: id };
  assert.deepEqual(changes.url.sourceEvidence, evidence);
  assert.equal(await shownUrl(), managed);
  assert.equal((await approved(changes.url)).playlistPublication, "published");
  assert.equal(await shownUrl(), reviewed);
  const worker = await db.festivalPlaylist.findUniqueOrThrow({ where: binding });
  assert.equal(worker.url, managed);
  const same = await propose("playlist", key, 1, { url: reviewed });
  assert.equal((await approved(same.changes.url)).playlistPublication, "unchanged");
  const removal = await propose("playlist", key, 2, { url: null });
  assert.equal((await approved(removal.changes.url)).playlistPublication, "removed");
  assert.equal(await shownUrl(), managed);
  assert.equal(await db.catalogPlaylistRefresh.count(), jobs);
});

test("a playlist needs a known edition and an address of its provider", async () => {
  const { slug, key, reviewed } = await festivalWithPlaylist();
  for (const [resourceKey, url, status] of [
    ["integration-playlist", reviewed, 422],
    [`${slug}:2025:spotify`, reviewed, 409],
    [key, "https://example.test/playlist", 422],
  ])
    assert.equal((await save("playlist", resourceKey, 0, { url })).status, status, resourceKey);
});

test("a playlist that changed during the review is kept, and only an open draft is withdrawn", async () => {
  const { key, binding, reviewed, other, shownUrl } = await festivalWithPlaylist();
  const first = await propose("playlist", key, 0, { url: reviewed });
  await approved(first.changes.url);
  const stale = await propose("playlist", key, 1, { url: null });
  await db.festivalPlaylistLink.update({ where: binding, data: { url: other } });
  await assertCanonicalConflict(stale.changes.url);
  assert.equal(await shownUrl(), other);
  const withdraw = async ({ id }) => (await admin.json(`/api/admin/drafts/${id}`, "DELETE")).status;
  assert.equal(await draftStatus(stale), "CONFLICT");
  assert.equal(await withdraw(stale), 409);
  assert.equal(await withdraw(await propose("playlist", key, 1, { url: reviewed })), 200);
  const withdrawn = { resourceKey: key, action: "DRAFT_DELETED" };
  assert.equal(await db.adminAuditEntry.count({ where: withdrawn }), 1);
});

/** Proposals that a refresh of a source queued before the recipes. */
async function queuedByRefresh() {
  const fixture = await addFestival();
  const run = await db.adminParserRun.create({
    data: {
      festivalSlug: fixture.slug,
      sourceId: "earlier-source",
      adapter: "json_ld_event",
      status: "SUCCEEDED",
      startedAt: new Date("2026-01-01T10:00:00Z"),
      finishedAt: new Date("2026-01-01T10:01:00Z"),
      log: [{ message: "Parse completed" }],
    },
  });
  const sourceUrl = "https://source.example.test/primary";
  const queue = (field, beforeValue, afterValue, bound = true) => {
    const evidence = [{ field, sourceUrl, observedAt: "2026-01-01T10:00:00Z", excerpt: field }];
    const scope = { kind: "scoped-refresh", refreshId: randomUUID(), editionYear: 2027 };
    return db.adminChange.create({
      data: {
        resourceKind: "FESTIVAL",
        resourceKey: fixture.slug,
        field,
        beforeValue,
        afterValue,
        baseRevision: 0,
        parserRunId: run.id,
        sourceEvidence: bound ? { ...scope, editionId: fixture.edition.id, evidence } : evidence,
      },
    });
  };
  const ticketStatus = async () => (await fixture.shown()).ticketStatus;
  return { ...fixture, run, queue, ticketStatus };
}

test("an observed ticket status is published once for its edition", async () => {
  const { queue, ticketStatus } = await queuedByRefresh();
  const change = await queue("ticketStatus", "unknown", "sold_out");
  assert.equal(await ticketStatus(), "unknown");
  await approved(change);
  assert.equal((await decide(change)).status, 409);
  assert.equal(await ticketStatus(), "sold_out");
  const { id, fields, editionYear } = await db.catalogPublication.findUniqueOrThrow({
    where: { sourceId: `admin:${change.id}` },
  });
  assert.deepEqual([fields, editionYear], [["ticketStatus"], 2027]);
  assert.equal(await db.catalogPlaylistRefresh.count({ where: { publicationId: id } }), 0);
});

test("an observation without its edition can only be rejected", async () => {
  // It could reach a later edition whose value happens to match.
  const { queue, ticketStatus } = await queuedByRefresh();
  const change = await queue("ticketStatus", "unknown", "sold_out", false);
  const refused = await decide(change);
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /missing its edition binding/);
  const { status } = await db.adminChange.findUniqueOrThrow({ where: { id: change.id } });
  assert.equal(status, "PENDING");
  assert.equal(await ticketStatus(), "unknown");
  assert.equal((await decide(change, "reject")).status, 200);
});

test("the approval of a date that an import already stored publishes nothing", async () => {
  const { edition, queue } = await queuedByRefresh();
  const change = await queue("startDate", "2027-07-28", "2027-07-29");
  const startDate = new Date("2027-07-29");
  await db.festivalEdition.update({ where: { id: edition.id }, data: { startDate } });
  assert.equal((await approved(change)).catalogPublicationId, null);
});

test("an administrator reads the log of an earlier parser run", async () => {
  const { run } = await queuedByRefresh();
  const answer = await admin.json(`/api/admin/parser-runs/${run.id}/log`);
  assert.equal(answer.status, 200);
  const { id, status, log } = await answer.json();
  assert.deepEqual([id, status, log], [run.id, "SUCCEEDED", run.log]);
  assert.equal((await admin.json("/api/admin/parser-runs/missing/log")).status, 404);
});

test("a refresh without a selected recipe or edition runs nothing", async () => {
  const { slug, festival, edition } = await addFestival();
  await db.festivalSource.create({
    data: {
      url: `https://${slug}.example.test/source`,
      festivalSlug: slug,
      festivalId: festival.id,
      editionId: edition.id,
      editionYear: 2027,
      strategies: ["json_ld_event"],
      refreshPolicy: "daily",
      configurationBackfilledAt: new Date(),
      enabled: true,
    },
  });
  const refresh = (year) => admin.json(`/api/admin/refresh/${slug}?year=${year}`, "POST");
  assert.equal((await refresh(2026)).status, 404);
  const unselected = await refresh(2027);
  assert.equal(unselected.status, 409);
  assert.match(await unselected.text(), /has a selected recipe/);
  assert.equal(await db.adminParserRun.count({ where: { festivalSlug: slug } }), 0);
});

test("one of two approvals of the same field at once wins", async () => {
  const resourceKey = `concurrent-${randomUUID()}`;
  const urls = ["https://a.example", "https://b.example"];
  const changes = await Promise.all(
    urls.map((afterValue) =>
      db.adminChange.create({
        data: {
          resourceKind: "LINK",
          resourceKey,
          field: "url",
          baseRevision: 0,
          beforeValue: "https://before.example",
          afterValue,
          sourceEvidence: { test: true },
        },
      }),
    ),
  );
  const answers = await Promise.all(changes.map((change) => decide(change)));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 409]);
  const where = { resourceKind_resourceKey: { resourceKind: "LINK", resourceKey } };
  const state = await db.adminResourceState.findUniqueOrThrow({ where });
  assert.equal(state.values.url, urls[answers.findIndex(({ status }) => status === 200)]);
  assert.equal(state.revision, 1);
});

test("every decision leaves an audit entry that nobody can change", async () => {
  const { slug } = await addArtist();
  const { changes } = await propose("artist", slug, 0, { officialUrl });
  await approved(changes.officialUrl);
  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { resourceKey: slug, action: "CHANGE_APPROVED" },
  });
  assert.equal(audit.actorLabel, adminUser.email);
  assert.ok(audit.evidence);
  const where = { id: audit.id };
  const tampered = { where, data: { action: "TAMPERED" } };
  await assert.rejects(db.adminAuditEntry.update(tampered), /append-only/);
  await assert.rejects(db.adminAuditEntry.delete({ where }), /append-only/);
});

test("a suggested festival is stored once with a clean address, and a robot gets nothing", async () => {
  const visitor = new SiteClient();
  const name = `Metal ${randomUUID()}`;
  const suggest = (values) =>
    visitor.json("/api/submissions", "POST", { year: 2028, website: "", notes: "", ...values });
  const first = await suggest({
    name: `  ${name.replace(" ", "   ")} `,
    officialUrl: "https://WWW.Example.test/festival#tickets",
    notes: "Official source",
  });
  assert.equal(first.status, 201);
  const where = { name };
  const stored = await db.festivalSubmission.findFirstOrThrow({ where, include: { audit: true } });
  assert.equal(stored.officialUrl, "https://www.example.test/festival");
  assert.equal(stored.notes, "Official source");
  assert.ok(stored.publicReference.length >= 20);
  assert.equal(stored.audit[0].action, "SUBMITTED");
  const officialUrl = "https://example.test/other";
  const again = await suggest({ name: name.toLowerCase(), officialUrl });
  assert.equal(again.status, 200);
  assert.equal((await again.json()).reference, stored.publicReference);
  const robot = await suggest({ name: `${name} Bot`, officialUrl, website: "filled" });
  assert.equal(robot.status, 400);
  assert.equal(await db.festivalSubmission.count({ where: { name: { contains: name } } }), 1);
});

test("the review of a suggestion is recorded for good", async () => {
  const name = `Reviewed ${randomUUID()}`;
  const suggestion = { name, year: 2028, officialUrl: "https://example.test/", website: "" };
  const visitor = new SiteClient();
  const { reference } = await (await visitor.json("/api/submissions", "POST", suggestion)).json();
  const review = { decision: "approve", reviewNote: "Official source verified" };
  const reviewed = await admin.json(`/api/admin/submissions/${reference}`, "POST", review);
  assert.equal(reviewed.status, 200);
  assert.equal((await reviewed.json()).status, "APPROVED");
  const audit = await db.festivalSubmissionAudit.findMany({
    where: { submission: { name } },
    orderBy: { createdAt: "asc" },
  });
  assert.deepEqual(
    audit.map(({ action }) => action),
    ["SUBMITTED", "APPROVED"],
  );
  const tampered = { where: { id: audit[1].id }, data: { action: "TAMPERED" } };
  await assert.rejects(db.festivalSubmissionAudit.update(tampered), /append-only/);
});

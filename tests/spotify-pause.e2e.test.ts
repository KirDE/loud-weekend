import { createPrismaClient } from "../lib/prisma-client.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { spotifyArtistFetcher } from "../lib/catalog/artist-spotify-stats.ts";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { TRACK_POLICY_MIGRATION_KEY } from "../lib/catalog/spotify-repertoire.ts";

// These jobs are plain JavaScript without types, so their paths are not resolved by the typecheck.
const statisticsModule: string = "../scripts/refresh-spotify-stats.mjs";
const identitiesModule: string = "../scripts/resolve-artist-identities.mjs";
const { runSpotifyStats } = await import(statisticsModule);
const { freshState, run: runIdentities } = await import(identitiesModule);

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The end of a pause must not depend on the time zone of the database session.
process.env.PGOPTIONS = "-c TimeZone=America/New_York";
const db = createPrismaClient();
const pauseKey = "playlist-provider-quota:spotify:v1";
const identitiesKey = "artist-identities";
const slug = "pause-" + randomUUID();
const hour = 3_600_000;
let directory: string;
let jobId: string;

/** Runs the real worker script and planner with a Spotify that refuses every request. */
const provider = `#!/usr/bin/env python3
import os, runpy, sys
from pathlib import Path
sys.argv = sys.argv[1:]
sys.path.insert(0, str(Path(sys.argv[0]).parent))
import requests, spotify_auth
spotify_auth.auth_headers = lambda: {}
def refuse(method, url, **kwargs):
    with open(os.environ["REQUEST_LOG"], "a") as log:
        log.write(url + "\\n")
    response = requests.Response()
    response.status_code = 429
    response.headers["Retry-After"] = "7200"
    return response
requests.request = refuse
runpy.run_path(sys.argv[0], run_name="__main__")
`;

async function playlistJob() {
  const log = path.join(directory, "requests");
  await writeFile(log, "");
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--experimental-strip-types", "scripts/playlist-provider-worker.ts", "spotify"],
    {
      env: {
        ...process.env,
        APP_ROOT: directory,
        PLAYLIST_LOCK_HELD: "true",
        PLAYLIST_PYTHON: path.join(directory, "python"),
        REQUEST_LOG: log,
        SETLIST_API_KEY: "synthetic",
      },
      timeout: 120_000,
    },
  ).catch((error: { stdout: string }) => error);
  const { status, diagnostic } = JSON.parse(stdout);
  return { status, diagnostic, requests: (await readFile(log, "utf8")).split("\n").length - 1 };
}

async function statisticsJob(retryAfter = "7200") {
  let requests = 0;
  const transport = async () => {
    requests++;
    return new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
  };
  const lease = await claimOperationalState(db, "artist-enrichment");
  try {
    const { providerStopped } = await runSpotifyStats({
      db,
      lease,
      fetchArtist: spotifyArtistFetcher(transport, () => ({ clientId: "id", secret: "key" })),
    });
    return { requests, providerStopped };
  } finally {
    await lease.release();
  }
}

const lookedUp = (name: string, daysAgo: number) => ({
  name,
  status: "unresolved",
  base: { status: "complete", attempts: 1 },
  enrichment: { status: "complete", attempts: 1 },
  candidates: { spotify: [], musicBrainz: [] },
  lookedUpAt: new Date(Date.now() - daysAgo * 24 * hour).toISOString(),
});
/** A new artist, two whose lookup is repeated, and one that only MusicBrainz is still asked about. */
async function storeIdentities() {
  const artists = {
    ...freshState(["New"]).artists,
    Older: lookedUp("Older", 50),
    Old: lookedUp("Old", 40),
    Started: {
      ...freshState(["Started"]).artists.Started,
      base: { status: "complete", attempts: 1 },
      candidates: { spotify: [], musicBrainz: [{ id: "started", spotifyUrls: [] }] },
    },
  };
  const payload = { schemaVersion: 1, artists };
  await db.operationalState.deleteMany({ where: { key: identitiesKey } });
  await db.operationalState.create({ data: { key: identitiesKey, payload } });
  return artists;
}

/** `refuse` can answer the token request ("token") or the Spotify search for an artist name. */
async function identityJob(
  t: TestContext,
  refuse: (request: string) => Response | undefined | Promise<void> = () => undefined,
) {
  const requests: string[] = [];
  const transport = t.mock.method(globalThis, "fetch", async (address: string) => {
    const url = new URL(address);
    if (url.hostname === "musicbrainz.org") {
      requests.push("musicbrainz " + (url.searchParams.get("query") ?? url.pathname));
      return Response.json({ artists: [] });
    }
    const request = url.searchParams.get("q") ?? "token";
    requests.push(request);
    const accepted = { access_token: "synthetic", artists: { items: [] } };
    return (await refuse(request)) ?? Response.json(accepted);
  });
  const store = await claimOperationalState(db, identitiesKey);
  try {
    const credentialsPath = path.join(directory, "credentials");
    const repeatNames = ["Older", "Old"];
    const { providerStopped } = await runIdentities({ db, store, credentialsPath, repeatNames });
    const saved = await db.operationalState.findUniqueOrThrow({ where: { key: identitiesKey } });
    const { artists } = saved.payload as { artists: Record<string, { lookedUpAt?: string }> };
    return { requests, providerStopped, artists };
  } finally {
    await store.release();
    transport.mock.restore();
  }
}
const refusal = (retryAfter: string) =>
  new Response(null, { status: 429, headers: { "Retry-After": retryAfter } });
const search = (name: string) => [name, `musicbrainz artist:"${name}"`];
const startedLinks = "musicbrainz /ws/2/artist/started";

async function pauseHours() {
  const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: pauseKey } });
  return (Date.parse((payload as { resetAt: string }).resetAt) - Date.now()) / hour;
}
/** Afterwards only a new pause can hold the playlist job back, not an earlier attempt. */
const forgetEarlierRuns = () =>
  db.operationalState.deleteMany({
    where: { key: { in: [pauseKey, `playlist-provider:v1:spotify:${jobId}`] } },
  });
const endPause = () =>
  db.operationalState.update({
    where: { key: pauseKey },
    data: { payload: { resetAt: new Date(Date.now() - 1000).toISOString() } },
  });

test.before(async () => {
  directory = await mkdtemp("/tmp/spotify-pause-test-");
  await writeFile(path.join(directory, "python"), provider, { mode: 0o700 });
  await writeFile(
    path.join(directory, "credentials"),
    JSON.stringify({ client_id: "id", client_secret: "key" }),
  );
  const spotifyId = "p".repeat(22);
  const artist = await db.artist.create({
    data: {
      slug,
      name: "Synthetic Act",
      aliases: [],
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      identities: { create: { provider: "spotify", externalId: spotifyId } },
      links: {
        create: {
          label: "Spotify",
          source: "spotify",
          url: `https://open.spotify.com/artist/${spotifyId}`,
          verified: true,
        },
      },
    },
  });
  await db.festival.create({
    data: {
      slug,
      name: "Synthetic",
      country: "Test",
      countryCode: "DE",
      genres: [],
      officialUrl: "https://example.test/",
      editions: {
        create: {
          year: 2027,
          status: "PARTIAL",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date(),
          lineup: { create: { artistId: artist.id, billing: "HEADLINER", position: 0 } },
          playlists: {
            create: {
              provider: "spotify",
              url: "https://open.spotify.com/playlist/" + "a".repeat(22),
            },
          },
        },
      },
    },
  });
  await db.operationalState.upsert({
    where: { key: TRACK_POLICY_MIGRATION_KEY },
    create: { key: TRACK_POLICY_MIGRATION_KEY, payload: { schemaVersion: 1, ready: true } },
    update: {},
  });
  const publication = await db.catalogPublication.create({
    data: {
      source: "ADMIN",
      sourceId: slug,
      festivalSlug: slug,
      editionYear: 2027,
      actorLabel: "test",
      fields: ["lineup"],
      lineupChanged: true,
      playlistRefresh: { create: { festivalSlug: slug, requestedAt: new Date("1900-01-01") } },
    },
    include: { playlistRefresh: true },
  });
  jobId = publication.playlistRefresh!.id;
});

test.after(async () => {
  await db.operationalState.deleteMany({
    where: { key: { in: [pauseKey, "artist-enrichment", identitiesKey] } },
  });
  await db.catalogPlaylistRefresh.updateMany({
    where: { festivalSlug: slug },
    data: { status: "SUCCEEDED", leaseOwner: null, leaseExpiresAt: null },
  });
  await db.festival.deleteMany({ where: { slug } });
  await db.artist.deleteMany({ where: { slug } });
  await rm(directory, { recursive: true, force: true });
  await db.$disconnect();
});

for (const stage of ["spotify_discovery", "spotify_apply"])
  test(`a long Retry-After in ${stage} stops both jobs until it is over`, async () => {
    if (stage === "spotify_apply")
      await db.catalogPlaylistRefresh.update({
        where: { id: jobId },
        data: {
          desiredPlan: {
            slug,
            edition_year: 2027,
            playlist_url: "https://open.spotify.com/playlist/" + "a".repeat(22),
            playlist_id: "a".repeat(22),
            track_uris: ["spotify:track:" + "b".repeat(22)],
            track_count: 1,
            artists_count: 1,
            report: [{ artist: "Synthetic Act" }],
          },
        },
      });
    await forgetEarlierRuns();
    const refused = await playlistJob();
    assert.equal(refused.requests, 1);
    assert.deepEqual(await statisticsJob(), { requests: 0, providerStopped: true });
    assert.equal(refused.status, stage === "spotify_apply" ? "FAILED" : "UNFINISHED");
    assert.equal(
      refused.diagnostic,
      `playlist_worker_failed stage=${stage} reason=` +
        (stage === "spotify_apply" ? "spotify_paused" : "spotify_discovery_checkpoint"),
    );
    assert.ok(Math.abs((await pauseHours()) - 2) < 0.1);
    await db.operationalState.deleteMany({
      where: { key: `playlist-provider:v1:spotify:${jobId}` },
    });
    assert.deepEqual(await playlistJob(), { status: "IDLE", diagnostic: undefined, requests: 0 });
    await endPause();
    assert.equal((await playlistJob()).requests, 1);
  });

test("a long Retry-After in the statistics job stops both jobs, for at most 24 hours", async () => {
  await forgetEarlierRuns();
  assert.deepEqual(await statisticsJob("9999999"), { requests: 1, providerStopped: true });
  assert.ok(Math.abs((await pauseHours()) - 24) < 0.1);
  assert.deepEqual(await statisticsJob(), { requests: 0, providerStopped: true });
  assert.equal((await playlistJob()).requests, 0);
  await endPause();
  assert.equal((await statisticsJob()).requests, 1);
  assert.ok(Math.abs((await pauseHours()) - 2) < 0.1);
});

test("a shorter answer to the other job does not shorten a running pause", async () => {
  const { pauseProvider } = await import("../lib/catalog/provider-pause.ts");
  await pauseProvider(db, "spotify", 3 * hour);
  await pauseProvider(db, "spotify", 1000);
  assert.ok(Math.abs((await pauseHours()) - 3) < 0.1);
});

test("a long Retry-After in the identity job stops all jobs and keeps the rest due", async (t) => {
  await forgetEarlierRuns();
  const before = await storeIdentities();
  const refused = await identityJob(t, (name) => (name === "Older" ? refusal("7200") : undefined));
  assert.deepEqual(refused.requests, ["token", ...search("New"), "Older", startedLinks]);
  assert.equal(refused.providerStopped, true);
  assert.ok(Math.abs((await pauseHours()) - 2) < 0.1);
  assert.ok(refused.artists.New.lookedUpAt);
  assert.ok(refused.artists.Started.lookedUpAt);
  assert.deepEqual(refused.artists.Older, before.Older);
  assert.deepEqual(refused.artists.Old, before.Old);
  assert.deepEqual(await statisticsJob(), { requests: 0, providerStopped: true });
  assert.equal((await playlistJob()).requests, 0);
  assert.deepEqual((await identityJob(t)).requests, []);
  await endPause();
  const { requests, providerStopped } = await identityJob(t);
  assert.deepEqual(requests, ["token", ...search("Older"), ...search("Old")]);
  assert.equal(providerStopped, false);
});

for (const [refusedRequest, retryAfter, sent] of [
  ["token", "7200", ["token"]],
  // The run does a short wait once.
  ["New", "1", ["token", "New", "New"]],
] as const)
  test(`the identity job stores a wait of ${retryAfter} seconds after "${sent}"`, async (t) => {
    await forgetEarlierRuns();
    const { New } = await storeIdentities();
    const { requests, artists } = await identityJob(t, (request) =>
      request === refusedRequest ? refusal(retryAfter) : undefined,
    );
    assert.deepEqual(requests, [...sent, startedLinks]);
    assert.deepEqual(artists.New, New);
    const { payload } = await db.operationalState.findUniqueOrThrow({ where: { key: pauseKey } });
    const { reportedAt, resetAt } = payload as { reportedAt: string; resetAt: string };
    assert.equal(Date.parse(resetAt) - Date.parse(reportedAt), Number(retryAfter) * 1000);
  });

test("a pause of another job stops the identity job before and during its run", async (t) => {
  const { pauseProvider } = await import("../lib/catalog/provider-pause.ts");
  const pause = () => pauseProvider(db, "spotify", hour);
  await forgetEarlierRuns();
  const { New, Older, Old } = await storeIdentities();
  await pause();
  const paused = await identityJob(t);
  assert.deepEqual(paused.requests, [startedLinks]);
  assert.equal(paused.providerStopped, true);
  assert.deepEqual(
    [paused.artists.New, paused.artists.Older, paused.artists.Old],
    [New, Older, Old],
  );

  await forgetEarlierRuns();
  const running = await identityJob(t, async (name) => {
    if (name === "New") await pause();
  });
  assert.deepEqual(running.requests, ["token", ...search("New")]);
  assert.ok(running.artists.New.lookedUpAt);
  assert.deepEqual([running.artists.Older, running.artists.Old], [Older, Old]);
});

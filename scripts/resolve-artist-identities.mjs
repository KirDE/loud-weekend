import { readFile, writeFile, rename } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { artistWords } from "../lib/catalog/artist-slug.ts";
import { isProviderPaused, pauseProvider } from "../lib/catalog/provider-pause.ts";
import { readCatalog } from "../lib/catalog/repository.ts";
import { retryAfterMs } from "../lib/notification-retry.ts";

/** The waits between the requests to the providers. Tests replace `sleep`. */
export const pace = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
// Case, accents, spaces and punctuation do not count, except in a name without a letter or digit.
const nameKey = (name) => {
  const text = name.normalize("NFKC").trim();
  return artistWords(text).replaceAll("-", "") || text;
};
const execFileAsync = promisify(execFile);
const retryableStatus = (status) => status === 429 || status >= 500;
// Providers add links later, so a lookup that found no single link is repeated after this time.
const repeatInterval = 30 * 24 * 60 * 60 * 1000;
// The longest wait that a run does itself when Spotify asks for one.
const longestWaitMs = 60_000;

/** Spotify refused a request and the run must not send more. `waitMs` is 0 if it named no wait. */
class SpotifyRefused extends Error {
  constructor(waitMs) {
    super("Spotify refused the request");
    this.waitMs = waitMs;
  }
}

export function freshState(names = []) {
  return {
    schemaVersion: 1,
    updatedAt: null,
    artists: Object.fromEntries(
      names.map((name) => [
        name,
        {
          name,
          status: "unresolved",
          base: { status: "pending", attempts: 0 },
          enrichment: { status: "pending", attempts: 0 },
        },
      ]),
    ),
  };
}

/**
 * `lookedUpAt` is the time of the last completed lookup. It is null when that time is unknown,
 * and missing before the first completed lookup. Artists without one come first, then the oldest.
 */
const lookupOrder = ({ lookedUpAt }) =>
  lookedUpAt === undefined ? -1 : Date.parse(lookedUpAt ?? "") || 0;
const byLastLookup = (left, right) => lookupOrder(left) - lookupOrder(right);

const needsRepeat = (artist, now) =>
  artist.enrichment.status === "complete" &&
  artist.status !== "linked" &&
  lookupOrder(artist) + repeatInterval <= now;

export function dueArtists(state, now = Date.now(), limit = 20, repeatNames = []) {
  const artists = Object.values(state.artists).sort(byLastLookup);
  const repeatable = new Set(repeatNames);
  return [
    ...artists.filter(
      (artist) =>
        ["pending", "retryable"].includes(artist.base.status) &&
        (!artist.base.nextAttemptAt || Date.parse(artist.base.nextAttemptAt) <= now),
    ),
    ...artists.filter((artist) => repeatable.has(artist.name) && needsRepeat(artist, now)),
  ].slice(0, limit);
}

export function dueEnrichment(state, now = Date.now(), limit = 20) {
  return Object.values(state.artists)
    .filter(
      (artist) =>
        artist.base.status === "complete" &&
        ["pending", "retryable"].includes(artist.enrichment.status) &&
        (!artist.enrichment.nextAttemptAt || Date.parse(artist.enrichment.nextAttemptAt) <= now),
    )
    .sort(byLastLookup)
    .slice(0, limit);
}

export function classify(name, spotify, musicBrainz) {
  const linked = musicBrainz
    .flatMap((candidate) =>
      candidate.spotifyUrls.map((url) => ({
        musicBrainz: candidate,
        spotify: spotify.find((item) => item.url === url),
      })),
    )
    .filter((pair) => pair.spotify);
  return {
    name,
    status: linked.length === 1 ? "linked" : linked.length > 1 ? "ambiguous" : "unresolved",
    linked,
    spotify,
    musicBrainz,
  };
}

async function atomicWrite(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function requestJson(url, options = {}, attempts = 4) {
  const isMusicBrainz = url.startsWith("https://musicbrainz.org/");
  let lastStatus = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let waitMs = 0;
    try {
      const response = await fetch(url, options);
      lastStatus = response.status;
      if (response.ok) return response.json();
      if (!isMusicBrainz) waitMs = retryAfterMs(response.headers.get("retry-after"), Date.now());
      if (!retryableStatus(response.status)) throw new Error(`HTTP ${response.status}`);
    } catch {
      if (attempt === attempts) break;
    }
    if (waitMs > longestWaitMs || (waitMs && attempt === attempts))
      throw new SpotifyRefused(waitMs);
    // One named wait per request keeps a full batch within the time limit of the job.
    if (waitMs) attempts = attempt + 1;
    await pace.sleep(Math.max(waitMs, attempt * 1000));
  }
  if (isMusicBrainz) {
    const { stdout } = await execFileAsync(
      "curl",
      [
        "--fail",
        "--silent",
        "--show-error",
        "--retry",
        "3",
        "--retry-all-errors",
        "--retry-delay",
        "2",
        "--user-agent",
        options.headers?.["User-Agent"],
        url,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return JSON.parse(stdout);
  }
  if (lastStatus === 429) throw new SpotifyRefused(0);
  throw new Error(`retryable HTTP ${lastStatus || "transport"}`);
}

async function spotifyToken(credentialsPath) {
  const credentials = credentialsPath
    ? JSON.parse(await readFile(credentialsPath, "utf8"))
    : {
        client_id: process.env.SPOTIFY_CLIENT_ID,
        client_secret: process.env.SPOTIFY_CLIENT_SECRET,
      };
  if (!credentials.client_id || !credentials.client_secret)
    throw new Error("Spotify client credentials are required");
  const basic = Buffer.from(`${credentials.client_id}:${credentials.client_secret}`).toString(
    "base64",
  );
  const payload = await requestJson("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  return payload.access_token;
}

async function resolveBase(name, token) {
  const spotifyPayload = await requestJson(
    `https://api.spotify.com/v1/search?type=artist&limit=10&q=${encodeURIComponent(name)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const spotify = spotifyPayload.artists.items.map((artist) => ({
    id: artist.id,
    name: artist.name,
    url: artist.external_urls.spotify,
    popularity: artist.popularity,
    exactName: nameKey(artist.name) === nameKey(name),
  }));
  await pace.sleep(1100);
  const headers = { "User-Agent": "FestivalRadar/1.0 (https://github.com/KirDE/loud-weekend)" };
  const payload = await requestJson(
    `https://musicbrainz.org/ws/2/artist?query=${encodeURIComponent(`artist:"${name}"`)}&limit=10&fmt=json`,
    { headers },
  );
  const musicBrainz = (payload.artists || [])
    .filter((artist) => nameKey(artist.name) === nameKey(name))
    .map((artist) => ({
      id: artist.id,
      name: artist.name,
      disambiguation: artist.disambiguation || "",
      score: artist.score,
      spotifyUrls: [],
      url: `https://musicbrainz.org/artist/${artist.id}`,
    }));
  // Base search is deliberately cheap. Relationship enrichment is a separate phase.
  return { spotify, musicBrainz };
}

async function enrich(candidate) {
  const headers = { "User-Agent": "FestivalRadar/1.0 (https://github.com/KirDE/loud-weekend)" };
  const detail = await requestJson(
    `https://musicbrainz.org/ws/2/artist/${candidate.id}?inc=url-rels+aliases&fmt=json`,
    { headers },
  );
  return {
    ...candidate,
    aliases: (detail.aliases || []).map((alias) => alias.name),
    spotifyUrls: (detail.relations || [])
      .map((relation) => relation.url?.resource)
      .filter((url) =>
        /^https:\/\/open\.spotify\.com\/artist\/[A-Za-z0-9]{22}\/?$/.test(url || ""),
      ),
  };
}

export async function run({
  database,
  statePath,
  store,
  credentialsPath,
  names = [],
  repeatNames = names,
  limit = 20,
  now = Date.now(),
}) {
  let state;
  if (store) state = store.payload?.schemaVersion === 1 ? store.payload : freshState(names);
  else {
    try {
      state = JSON.parse(await readFile(statePath, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      state = freshState(names);
    }
  }
  for (const name of names) state.artists[name] ??= freshState([name]).artists[name];
  const save = (value) => (store ? store.save(value) : atomicWrite(statePath, value));
  let providerStopped = await isProviderPaused(database, "spotify");
  const stopSpotify = async (error) => {
    if (!(error instanceof SpotifyRefused)) throw error;
    providerStopped = true;
    if (error.waitMs) await pauseProvider(database, "spotify", error.waitMs);
  };
  const token = providerStopped
    ? undefined
    : await spotifyToken(credentialsPath).catch(stopSpotify);
  const repeated = { lookedUp: 0, linked: 0 };
  for (const artist of dueArtists(state, now, limit, repeatNames)) {
    // Another job can store a pause during this run.
    providerStopped ||= await isProviderPaused(database, "spotify");
    if (providerStopped) break;
    const before = structuredClone(artist);
    if (artist.enrichment.status === "complete") {
      // A repeated lookup starts both steps again, with the retry delays of a first lookup.
      artist.lookedUpAt ??= null;
      artist.base = { status: "pending", attempts: 0 };
      artist.enrichment = { status: "pending", attempts: 0 };
    }
    artist.base.attempts += 1;
    try {
      const base = await resolveBase(artist.name, token);
      artist.candidates = base;
      artist.base.status = "complete";
      delete artist.base.nextAttemptAt;
      artist.status = "unresolved";
    } catch (error) {
      if (error instanceof SpotifyRefused) {
        // This artist was not looked up, so it stays due without a failed attempt.
        state.artists[artist.name] = before;
        await stopSpotify(error);
        break;
      }
      artist.status = "retryable";
      artist.base.status = "retryable";
      artist.base.lastError = String(error.message).slice(0, 300);
      artist.base.nextAttemptAt = new Date(
        now + Math.min(24, 2 ** artist.base.attempts) * 60 * 60 * 1000,
      ).toISOString();
    }
    state.updatedAt = new Date().toISOString();
    await save(state);
  }
  // This step sends requests to MusicBrainz only, so a Spotify pause does not stop it.
  for (const artist of dueEnrichment(state, now, limit)) {
    artist.enrichment.attempts += 1;
    try {
      const enriched = [];
      for (const candidate of artist.candidates.musicBrainz) {
        await pace.sleep(1100);
        enriched.push(await enrich(candidate));
      }
      artist.enrichment.status = "complete";
      delete artist.enrichment.nextAttemptAt;
      Object.assign(artist, classify(artist.name, artist.candidates.spotify, enriched));
      if (artist.lookedUpAt !== undefined) {
        repeated.lookedUp += 1;
        if (artist.status === "linked") repeated.linked += 1;
      }
      artist.lookedUpAt = new Date(now).toISOString();
    } catch (error) {
      artist.status = "retryable";
      artist.enrichment.status = "retryable";
      artist.enrichment.lastError = String(error.message).slice(0, 300);
      artist.enrichment.nextAttemptAt = new Date(
        now + Math.min(24, 2 ** artist.enrichment.attempts) * 60 * 60 * 1000,
      ).toISOString();
    }
    state.updatedAt = new Date().toISOString();
    await save(state);
  }
  return { state, repeated, providerStopped };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const { db } = await import("../lib/db.ts");
  const { database } = await import("../lib/database.ts");
  const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
  let store;
  try {
    const { artists } = await readCatalog();
    store = await claimOperationalState(database, "artist-identities");
    const { state, repeated, providerStopped } = await run({
      database,
      store,
      credentialsPath: process.env.SPOTIFY_CREDENTIALS_PATH,
      names: artists.map(({ name }) => name),
      // A stored Spotify identity, for example a reviewed one, is final.
      repeatNames: artists.filter(({ identities }) => !identities.spotify).map(({ name }) => name),
      limit: Number(process.env.IDENTITY_BATCH_SIZE || 20),
    });
    console.log(
      JSON.stringify({
        updatedAt: state.updatedAt,
        repeated,
        providerStopped,
        counts: Object.values(state.artists).reduce(
          (counts, artist) => ({ ...counts, [artist.status]: (counts[artist.status] || 0) + 1 }),
          {},
        ),
      }),
    );
  } finally {
    await store?.release();
    await db.$disconnect();
  }
}

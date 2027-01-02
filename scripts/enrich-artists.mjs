import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  publishArtistEnrichment as publishPersistedEnrichment,
  exactArtistName,
  validateEnrichmentProfile,
} from "../lib/catalog/artist-enrichment-publication.ts";
import {
  boundedEnrichmentEvidence,
  readEnrichmentState,
} from "../lib/catalog/artist-enrichment-state.ts";
import { artistBatch } from "../lib/catalog/artist-batch.ts";
import { runArtistLinks } from "../lib/catalog/artist-link-job.ts";
import { runArtistMedia } from "../lib/catalog/artist-media-job.ts";
import { wikimediaRequests } from "../lib/catalog/wikimedia-requests.ts";
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { verifiedSpotifyArtistId } from "../lib/artist-spotify-identity.ts";
import { profileCheckDays } from "../lib/domain/artist.ts";
import { retryAfterMs } from "../lib/notification-retry.ts";
const userAgent =
  process.env.MUSICBRAINZ_USER_AGENT || "FestivalRadar/1.0 (https://github.com/KirDE/loud-weekend)";
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
// MusicBrainz allows one request per second.
const requestIntervalMs = 1100;
// A longer wait ends the run. Later runs send no request before the time that MusicBrainz asked for.
const longestWaitMs = 60_000;
// The profiles, the links and the media get a third of the run each, so that slow answers in one step do not stop
// the others. The run ends before the other jobs that use MusicBrainz or this lease start.
const stepMs = 5 * 60_000;
// MusicBrainz gets new artists and aliases, so a check without a single match is repeated earlier.
const unresolvedCheckDays = 30;
const nameSearchReasons = ["truncated_provider_search", "multiple_exact_matches", "no_exact_match"];

/** The verified Spotify address of an artist that has no MusicBrainz identity yet. */
function spotifyAddress(artist) {
  if (artist.identities.some(({ provider }) => provider === "musicbrainz")) return null;
  const spotifyId = verifiedSpotifyArtistId(artist);
  return spotifyId && `https://open.spotify.com/artist/${spotifyId}`;
}

function isDue(artist, now) {
  const { enrichmentCheckedAt, enrichmentReason } = artist;
  // So far only the search by name has failed. The Spotify address was not looked up.
  if (nameSearchReasons.includes(enrichmentReason) && spotifyAddress(artist)) return true;
  const days = enrichmentReason ? unresolvedCheckDays : profileCheckDays;
  return !enrichmentCheckedAt || enrichmentCheckedAt.getTime() + days * 86_400_000 <= now.getTime();
}

function normalized(value) {
  return exactArtistName(value);
}

/**
 * The artist that MusicBrainz names for a Spotify address, in the shape of a search result.
 * Returns null if MusicBrainz knows no artist for the address.
 */
async function readSpotifyAddress(resource, { fetchAddress, fetchArtist }) {
  const answer = await fetchAddress(resource);
  if (!answer) return null;
  const linked = (answer.relations ?? []).flatMap(({ artist, ended }) =>
    artist && !ended ? [{ id: artist.id, name: artist.name }] : [],
  );
  // One artist can name the address twice, for example for streams with and without a fee.
  const artists = [...new Map(linked.map((artist) => [artist.id, artist])).values()];
  if (!artists.length) return null;
  if (artists.length > 1) return { resource, count: artists.length, artists };
  const { id, name, aliases, tags, ...places } = await fetchArtist(artists[0].id);
  const named = (place) => (places[place] ? { [place]: { name: places[place].name } } : {});
  const artist = {
    id,
    name,
    aliases: (aliases ?? []).map((alias) => ({ name: alias.name })),
    ...named("area"),
    ...named("begin-area"),
    tags: (tags ?? []).map((tag) => ({ name: tag.name, count: tag.count })),
  };
  return { resource, count: 1, artists: [artist] };
}

function chooseExact(name, artists) {
  const exact = artists.filter((artist) =>
    [artist.name, ...(artist.aliases || []).map((alias) => alias.name)].some(
      (candidate) => normalized(candidate) === normalized(name),
    ),
  );
  if (exact.length !== 1)
    return { match: null, reason: exact.length ? "multiple_exact_matches" : "no_exact_match" };
  return { match: exact[0], reason: null };
}

const request = async (url, pause) => (await send(url, pause)).json();

const maxFailures = 4;
// MusicBrainz is busy with the requests of all its users and names the time of the next attempt, mostly 1 second.
const maxBusyAnswers = 10;
const longestBusyWaitMs = 5000;

/** Requests an address again after a temporary failure. */
export async function send(url, pause) {
  let failures = 0;
  let busyAnswers = 0;
  while (true) {
    let response;
    try {
      response = await fetch(url, {
        headers: { "user-agent": userAgent },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      if (++failures === maxFailures) throw new Error("source_unavailable");
      await pause(2 ** failures * 1000);
      continue;
    }
    if (response.ok) return response;
    const requestedWait = retryAfterMs(response.headers.get("retry-after"), Date.now());
    const busy = response.status === 503 && requestedWait > 0 && requestedWait <= longestBusyWaitMs;
    if (busy) busyAnswers += 1;
    else failures += 1;
    if (
      failures === maxFailures ||
      busyAnswers === maxBusyAnswers ||
      requestedWait > longestWaitMs ||
      ![429, 500, 502, 503, 504].includes(response.status)
    )
      throw new Error(`musicbrainz_http_${response.status}`, { cause: { requestedWait } });
    await pause(Math.max(busy ? requestIntervalMs : 2 ** failures * 1000, requestedWait));
  }
}

/**
 * Checks the artists that are due, oldest check first, in one bounded batch. The publication
 * stores the check of each artist, so the next run continues with the remaining artists.
 */
export async function runEnrichment({
  database,
  store,
  pause = sleep,
  fetchSearch = (name) =>
    request(
      `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(
        `artist:"${name.replace(/["\\]/g, "\\$&")}"`,
      )}&fmt=json&limit=10`,
      pause,
    ),
  fetchAddress = (resource) =>
    request(
      `https://musicbrainz.org/ws/2/url?resource=${encodeURIComponent(resource)}&inc=artist-rels&fmt=json`,
      pause,
    ).catch((error) => {
      // MusicBrainz does not know the address. That is an answer, not an outage.
      if (error.message === "musicbrainz_http_404") return null;
      throw error;
    }),
  fetchArtist = (id) =>
    request(`https://musicbrainz.org/ws/2/artist/${id}?inc=aliases+tags&fmt=json`, pause),
  publish: publishArtistEnrichment = publishPersistedEnrichment,
  now = () => new Date(),
  // Hourly runs work through 1200 artists in half a day.
  maxArtists = 100,
}) {
  // First publish what an interrupted run has checked. A published batch is kept in its
  // audit entry, so the next batch can replace it here.
  const published = await publishArtistEnrichment(database, store);
  const state = readEnrichmentState(store.payload);
  for (const key of ["cache", "result", "publication", "work", "nextRunAt"]) delete state[key];
  if (published) delete state.importedEvidence;
  const batch = artistBatch({
    artists: await database.orm.public.Artist.orderBy((artist) => artist.slug.asc())
      .select("id", "slug", "name", "enrichmentCheckedAt", "enrichmentReason", "identityState")
      .include("identities", (rows) => rows.select("provider", "externalId"))
      .include("links", (rows) => rows.select("source", "url", "verified"))
      .all(),
    checkedAt: (artist) => artist.enrichmentCheckedAt,
    failedChecks: state.enrichmentRun?.failedChecks,
    maxRequests: maxArtists,
  });
  const cache = {};
  const profiles = {};
  const manualReview = [];
  const startedAt = now();
  const generatedAt = startedAt.toISOString();
  const checkedAt = generatedAt.slice(0, 10);
  const run = {
    checked: 0,
    failed: 0,
    deferred: 0,
    pausedUntil: state.enrichmentRun?.pausedUntil ?? null,
  };
  const checkpoint = async () => {
    const result = { schemaVersion: 1, generatedAt, source: "musicbrainz", profiles, manualReview };
    const { importedEvidence = null } = state;
    boundedEnrichmentEvidence({ result, cache, importedEvidence });
    await store.save({
      ...state,
      ...(run.checked && { cache, result }),
      enrichmentRun: { ...run, checkedAt: generatedAt, failedChecks: batch.failedChecks() },
    });
  };
  let nextRequestAt = 0;
  const paced =
    (send) =>
    async (...values) => {
      const wait = nextRequestAt - now().getTime();
      if (wait > 0) await pause(wait);
      let requestedWait = 0;
      try {
        return await send(...values);
      } catch (error) {
        requestedWait = error.cause?.requestedWait ?? 0;
        if (requestedWait > longestWaitMs)
          run.pausedUntil = new Date(now().getTime() + requestedWait).toISOString();
        throw error;
      } finally {
        nextRequestAt = now().getTime() + Math.max(requestIntervalMs, requestedWait);
      }
    };
  const searchName = paced(fetchSearch);
  const addressSources = { fetchAddress: paced(fetchAddress), fetchArtist: paced(fetchArtist) };
  for (const artist of batch.artists) {
    if (!isDue(artist, startedAt)) continue;
    const stopped = Date.parse(run.pausedUntil) > now().getTime() || now() - startedAt >= stepMs;
    if (stopped || !batch.startRequest(artist, now())) {
      run.deferred += 1;
      continue;
    }
    const { name, slug: key } = artist;
    const address = spotifyAddress(artist);
    let search;
    try {
      search = address && (await readSpotifyAddress(address, addressSources));
      search ??= await searchName(name);
    } catch {
      // Never persist provider exception text: it can contain credentials.
      run.failed += 1;
      continue;
    }
    let profile;
    let reason;
    try {
      boundedEnrichmentEvidence({ [key]: search });
      cache[key] = search;
      const selected = chooseExact(name, search.artists || []);
      if (!Number.isSafeInteger(search.count) || search.count < 0)
        reason = "unbounded_provider_search";
      else if (search.count > (search.artists || []).length) reason = "truncated_provider_search";
      else if (search.count < (search.artists || []).length) reason = "invalid_provider_count";
      // Any second artist makes the address ambiguous, whatever its name is.
      else if (search.resource && search.count !== 1) reason = "multiple_spotify_address_artists";
      else if (!selected.match) reason = selected.reason;
      else {
        const artist = selected.match;
        const sourceUrl = `https://musicbrainz.org/artist/${artist.id}`;
        profile = {
          identities: { musicbrainz: artist.id },
          ...(artist.area?.name || artist["begin-area"]?.name
            ? { origin: artist.area?.name || artist["begin-area"]?.name }
            : {}),
          genres: (artist.tags || [])
            .filter(({ count = 0 }) => count > 0)
            .sort((a, b) => b.count - a.count)
            .slice(0, 5)
            .map(({ name: tag }) => tag),
          // A search result has no relations. lib/catalog/artist-link-job.ts reads the links.
          links: [],
          provenance: [
            { field: "identity", source: "musicbrainz", url: sourceUrl, checkedAt },
            ...(artist.area?.name || artist["begin-area"]?.name
              ? [{ field: "origin", source: "musicbrainz", url: sourceUrl, checkedAt }]
              : []),
            ...((artist.tags || []).length
              ? [{ field: "genres", source: "musicbrainz", url: sourceUrl, checkedAt }]
              : []),
          ],
        };
        validateEnrichmentProfile(name, profile, search);
      }
    } catch {
      reason = "invalid_provider_evidence";
    }
    if (search.resource && reason === "no_exact_match") reason = "spotify_address_other_name";
    else if (address && nameSearchReasons.includes(reason)) reason = "unknown_spotify_address";
    if (reason) manualReview.push({ name, slug: key, reason });
    else profiles[key] = profile;
    run.checked += 1;
    batch.stored(artist);
    // Each save writes the evidence of the whole batch.
    if (run.checked % 10 === 0) await checkpoint();
  }
  await checkpoint();
  const publication = run.checked ? await publishArtistEnrichment(database, store) : null;
  return {
    ...run,
    changed: publication?.changed ?? 0,
    catalogue: await enrichmentCoverage(database),
  };
}

/** What the job has established for the whole catalogue so far. */
async function enrichmentCoverage({ orm }) {
  const artists = await orm.public.Artist.select(
    "genres",
    "origin",
    "enrichmentCheckedAt",
    "enrichmentReason",
  ).all();
  const checked = artists.filter((artist) => artist.enrichmentCheckedAt);
  const unresolved = {};
  for (const { enrichmentReason: reason } of checked)
    if (reason) unresolved[reason] = (unresolved[reason] ?? 0) + 1;
  return {
    artists: artists.length,
    checked: checked.length,
    resolved: checked.filter((artist) => !artist.enrichmentReason).length,
    unresolved,
    withGenres: artists.filter((artist) => artist.genres?.length).length,
    withOrigin: artists.filter((artist) => artist.origin).length,
  };
}

const linkSources = {
  fetchMusicBrainz: (id) =>
    request(`https://musicbrainz.org/ws/2/artist/${id}?inc=url-rels&fmt=json`, sleep).catch(
      (error) => {
        // A deleted artist names no links any more.
        if (error.message === "musicbrainz_http_404") return { id, relations: [] };
        throw error;
      },
    ),
  fetchWikidata: (item) =>
    request(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${item}&props=claims&format=json`,
      sleep,
    ),
};

const mediaSources = {
  ...linkSources,
  ...wikimediaRequests((url) => send(url, sleep)),
  fetchWikidata: (item) =>
    request(
      `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${item}` +
        "&props=claims|sitelinks|info&sitefilter=enwiki|dewiki|ruwiki&format=json",
      sleep,
    ),
};

async function main() {
  const { db } = await import("../lib/db.ts");
  const { database } = await import("../lib/database.ts");
  const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
  let store;
  try {
    store = await claimOperationalState(database, "artist-enrichment");
    const startedAt = Date.now();
    const enrichment = await runEnrichment({ database, store });
    const pause = () => sleep(requestIntervalMs);
    const limits = { database, store, pause, longestWaitMs };
    const links = await runArtistLinks({
      ...limits,
      ...linkSources,
      deadline: startedAt + 2 * stepMs,
    });
    const media = await runArtistMedia({
      ...limits,
      sources: mediaSources,
      deadline: startedAt + 3 * stepMs,
    });
    process.stdout.write(`${JSON.stringify({ ...enrichment, links, media })}\n`);
  } finally {
    await store?.release();
    await db.$disconnect();
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((error) => {
    process.stderr.write(
      `Artist enrichment failed; durable progress retained: ${jobFailureReason(error)}\n`,
    );
    process.exitCode = 1;
  });
}

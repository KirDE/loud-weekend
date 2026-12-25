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
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { profileCheckDays } from "../lib/domain/artist.ts";
import { retryAfterMs } from "../lib/notification-retry.ts";
const userAgent =
  process.env.MUSICBRAINZ_USER_AGENT || "FestivalRadar/1.0 (https://github.com/KirDE/loud-weekend)";
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
// MusicBrainz allows one request per second.
const requestIntervalMs = 1100;
// A longer wait ends the run. Later runs send no request before the time that MusicBrainz asked for.
const longestWaitMs = 60_000;
// Ends before the other jobs that use MusicBrainz or this lease start.
const maxRunMs = 15 * 60_000;
// MusicBrainz gets new artists and aliases, so a check without a single match is repeated earlier.
const unresolvedCheckDays = 30;

function isDue({ enrichmentCheckedAt, enrichmentReason }, now) {
  const days = enrichmentReason ? unresolvedCheckDays : profileCheckDays;
  return !enrichmentCheckedAt || enrichmentCheckedAt.getTime() + days * 86_400_000 <= now.getTime();
}

function normalized(value) {
  return exactArtistName(value);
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

async function request(url, pause, attempts = 4) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": userAgent },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      if (attempt === attempts) throw new Error("source_unavailable");
      await pause(2 ** attempt * 1000);
      continue;
    }
    if (response.ok) return response.json();
    const requestedWait = retryAfterMs(response.headers.get("retry-after"), Date.now());
    if (
      attempt === attempts ||
      requestedWait > longestWaitMs ||
      ![429, 500, 502, 503, 504].includes(response.status)
    )
      throw new Error(`musicbrainz_http_${response.status}`, { cause: { requestedWait } });
    await pause(Math.max(2 ** attempt * 1000, requestedWait));
  }
}

/**
 * Checks the artists that are due, oldest check first, in one bounded batch. The publication
 * stores the check of each artist, so the next run continues with the remaining artists.
 */
export async function runEnrichment({
  db,
  store,
  pause = sleep,
  fetchSearch = (name) =>
    request(
      `https://musicbrainz.org/ws/2/artist/?query=${encodeURIComponent(
        `artist:"${name.replace(/["\\]/g, "\\$&")}"`,
      )}&fmt=json&limit=10`,
      pause,
    ),
  publish: publishArtistEnrichment = publishPersistedEnrichment,
  now = () => new Date(),
  // Hourly runs work through 1200 artists in half a day.
  maxRequests = 100,
}) {
  // First publish what an interrupted run has checked. A published batch is kept in its
  // audit entry, so the next batch can replace it here.
  const published = await publishArtistEnrichment(db, store);
  const state = readEnrichmentState(store.payload);
  for (const key of ["cache", "result", "publication", "work", "nextRunAt"]) delete state[key];
  if (published) delete state.importedEvidence;
  const batch = artistBatch({
    artists: await db.artist.findMany({
      select: {
        id: true,
        slug: true,
        name: true,
        enrichmentCheckedAt: true,
        enrichmentReason: true,
      },
      orderBy: { slug: "asc" },
    }),
    checkedAt: (artist) => artist.enrichmentCheckedAt,
    failedChecks: state.enrichmentRun?.failedChecks,
    maxRequests,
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
  for (const artist of batch.artists) {
    if (!isDue(artist, startedAt)) continue;
    const stopped = Date.parse(run.pausedUntil) > now().getTime() || now() - startedAt >= maxRunMs;
    if (stopped || !batch.startRequest(artist, now())) {
      run.deferred += 1;
      continue;
    }
    const { name, slug: key } = artist;
    const wait = nextRequestAt - now().getTime();
    if (wait > 0) await pause(wait);
    let search;
    let requestedWait = 0;
    try {
      search = await fetchSearch(name);
    } catch (error) {
      // Never persist provider exception text: it can contain credentials.
      run.failed += 1;
      requestedWait = error.cause?.requestedWait ?? 0;
      if (requestedWait > longestWaitMs)
        run.pausedUntil = new Date(now().getTime() + requestedWait).toISOString();
      continue;
    } finally {
      nextRequestAt = now().getTime() + Math.max(requestIntervalMs, requestedWait);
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
    if (reason) manualReview.push({ name, slug: key, reason });
    else profiles[key] = profile;
    run.checked += 1;
    batch.stored(artist);
    // Each save writes the evidence of the whole batch.
    if (run.checked % 10 === 0) await checkpoint();
  }
  await checkpoint();
  const publication = run.checked ? await publishArtistEnrichment(db, store) : null;
  return { ...run, changed: publication?.changed ?? 0, catalogue: await enrichmentCoverage(db) };
}

/** What the job has established for the whole catalogue so far. */
async function enrichmentCoverage(db) {
  const artists = await db.artist.findMany({
    select: { genres: true, origin: true, enrichmentCheckedAt: true, enrichmentReason: true },
  });
  const checked = artists.filter((artist) => artist.enrichmentCheckedAt);
  const unresolved = {};
  for (const { enrichmentReason: reason } of checked)
    if (reason) unresolved[reason] = (unresolved[reason] ?? 0) + 1;
  return {
    artists: artists.length,
    checked: checked.length,
    resolved: checked.filter((artist) => !artist.enrichmentReason).length,
    unresolved,
    withGenres: artists.filter((artist) => artist.genres.length).length,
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

async function main() {
  const { db } = await import("../lib/db.ts");
  const { claimOperationalState } = await import("../lib/catalog/operational-state.ts");
  let store;
  try {
    store = await claimOperationalState(db, "artist-enrichment");
    const deadline = Date.now() + maxRunMs;
    const enrichment = await runEnrichment({ db, store });
    const links = await runArtistLinks({
      db,
      store,
      ...linkSources,
      pause: () => sleep(requestIntervalMs),
      deadline,
      longestWaitMs,
    });
    process.stdout.write(`${JSON.stringify({ ...enrichment, links })}\n`);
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

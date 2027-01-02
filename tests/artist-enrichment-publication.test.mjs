// test-suite: artist-enrichment
import { storedRows } from "./support/stored-rows.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  publishArtistEnrichment,
  validateEnrichmentProfile,
} from "../lib/catalog/artist-enrichment-publication.ts";
import { boundedEnrichmentEvidence } from "../lib/catalog/artist-enrichment-state.ts";
import { jobFailureReason } from "../lib/catalog/job-failure.ts";
import { runEnrichment } from "../scripts/enrich-artists.mjs";

test("symlinked release entrypoint runs instead of silently exiting", () => {
  const dir = mkdtempSync(join(tmpdir(), "festival-enrichment-entry-"));
  try {
    const link = join(dir, "enrich-artists.mjs");
    symlinkSync(fileURLToPath(new URL("../scripts/enrich-artists.mjs", import.meta.url)), link);
    const run = spawnSync(process.execPath, ["--experimental-strip-types", link], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "" },
      timeout: 10_000,
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /Artist enrichment failed; durable progress retained/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const id = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const url = `https://musicbrainz.org/artist/${id}`;
const proof = (field) => ({ field, source: "musicbrainz", url, checkedAt: "2026-10-01" });
export function fixture() {
  const profile = {
    identities: { musicbrainz: id, setlistFm: id },
    origin: "Germany",
    genres: ["metal"],
    links: [
      {
        label: "Official site",
        url: "https://synthetic.example/",
        source: "official",
        verified: true,
      },
    ],
    provenance: ["identity", "origin", "genres"].map(proof),
  };
  const search = {
    count: 1,
    artists: [
      {
        id,
        name: "Synthetic Artist",
        area: { name: "Germany" },
        tags: [{ name: "metal", count: 2 }],
        relations: [{ type: "official homepage", url: { resource: "https://synthetic.example/" } }],
      },
    ],
  };
  const artist = {
    id: "canonical",
    slug: "synthetic",
    name: "Synthetic Artist",
    aliases: [],
    genres: [],
    origin: null,
    identityState: "UNRESOLVED",
    identities: [],
    provenance: [],
    links: [],
  };
  return {
    profile,
    search,
    artist,
    payload: {
      cache: { synthetic: search },
      result: {
        schemaVersion: 1,
        source: "musicbrainz",
        generatedAt: "2026-10-02T00:00:00.000Z",
        profiles: { synthetic: profile },
        manualReview: [],
      },
      nextRunAt: "2099-01-01T00:00:00.000Z",
    },
  };
}
function database(f = fixture()) {
  let state = structuredClone({
    payload: f.payload,
    artists: [f.artist],
    adminValues: {},
    decisions: [],
    audits: [],
    lease: true,
    finalLease: true,
    // Apart from the canonical fields that the tests compare.
    checks: {},
  });
  const isMatch = (conditions) => (row) =>
    Object.entries(conditions).every(([field, value]) => row[field] === value);
  const added = (field) => ({
    create: async (row) => state.artists.find(({ id }) => id === row.artistId)[field].push(row),
  });
  const db = storedRows(
    {
      Artist: {
        rows: () => structuredClone(state.artists.map((a) => ({ ...a, ...state.checks[a.slug] }))),
        where(condition) {
          if (typeof condition === "function")
            return {
              async updateAndCount(check) {
                const slugs = condition({ slug: { in: (values) => values } });
                for (const slug of slugs) state.checks[slug] = check;
              },
            };
          const found = state.artists.filter(isMatch(condition));
          const updateAll = async (values) => found.forEach((row) => Object.assign(row, values));
          const models = { Artist: { rows: structuredClone(found), updateAll } };
          return storedRows(models).orm.public.Artist;
        },
      },
      ArtistIdentity: {
        rows: (conditions) =>
          state.artists.flatMap((a) => a.identities).filter(isMatch(conditions)),
        ...added("identities"),
      },
      ArtistLink: added("links"),
      ArtistProvenance: added("provenance"),
      AdminResourceState: () => [{ values: state.adminValues }],
      AdminChange: () => state.decisions,
      AdminAuditEntry: { create: async (entry) => state.audits.push(entry) },
      OperationalState: () => [{ payload: structuredClone(state.payload) }],
    },
    // The check of the lease binds two values, and the write under the lease also the new payload.
    (values) => {
      if (values.length === 2) return state.lease ? [{ key: values[0] }] : [];
      if (state.finalLease) state.payload = JSON.parse(values[0]);
      return { affectedRows: state.finalLease ? 1 : 0 };
    },
  );
  db.transaction = async (run, options) => {
    assert.equal(options.isolationLevel, "Serializable");
    const snapshot = structuredClone(state);
    try {
      return await run(db);
    } catch (error) {
      state = snapshot;
      throw error;
    }
  };
  return Object.defineProperty(db, "state", { get: () => state });
}
const lease = { key: "artist-enrichment", owner: "test-owner" };

test("validates exact persisted evidence, preserving punctuation and accents", () => {
  const { profile, search } = fixture();
  assert.equal(validateEnrichmentProfile("SYNTHETIC ARTIST", profile, search).url, url);
  for (const name of ["Synthetic-Artist", "Synthetic Artíst", "Other"])
    assert.throws(() => validateEnrichmentProfile(name, profile, search), /no_exact_match/);
  search.artists.push({ ...search.artists[0], id: otherId });
  search.count = 2;
  assert.throws(
    () => validateEnrichmentProfile("Synthetic Artist", profile, search),
    /multiple_exact_matches/,
  );
});
test("rejects truncated search, changed identity, tampered values and missing evidence", () => {
  for (const mutate of [
    (f) => {
      f.search.count = 11;
    },
    (f) => {
      f.profile.identities.musicbrainz = otherId;
    },
    (f) => {
      delete f.search.count;
    },
    (f) => {
      f.profile.origin = "France";
    },
    (f) => {
      f.profile.genres = ["pop"];
    },
    (f) => {
      f.profile.links[0].url = "https://unproven.example/";
    },
    (f) => {
      f.profile.links.push({ ...f.profile.links[0] });
    },
    (f) => {
      f.profile.provenance = [proof("identity")];
    },
    (f) => {
      f.profile.provenance[0].checkedAt = "2026-02-30";
    },
    (f) => {
      f.profile.provenance[0].source = "official";
    },
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => validateEnrichmentProfile(f.artist.name, f.profile, f.search));
  }
});
test(
  "fills only bounded fields with provenance and an atomic rece" +
    "ipt; repeat and new process change zero",
  async () => {
    const db = database();
    const result = await publishArtistEnrichment(db, lease);
    assert.equal(result.changed, 4);
    assert.deepEqual(result.reviews, []);
    const a = db.state.artists[0];
    assert.equal(a.identities.length, 1); // No inferred setlist.fm identity.
    assert.equal(a.identityState, "UNRESOLVED");
    assert.equal(a.links[0].source, "musicbrainz");
    assert.equal(a.links[0].verified, false);
    assert.deepEqual(
      a.provenance.map((p) => p.field),
      ["identity", "origin", "genres", "links"],
    );
    const snapshot = structuredClone(db.state);
    assert.equal((await publishArtistEnrichment(db, lease)).changed, 0);
    assert.deepEqual(db.state, snapshot);
    const restarted = database();
    Object.assign(restarted.state, snapshot);
    assert.equal((await publishArtistEnrichment(restarted, lease)).changed, 0);
    // A newly generated result still preserves existing rows and their provenance.
    restarted.state.payload.result.generatedAt = "2026-10-03T00:00:00.000Z";
    assert.equal((await publishArtistEnrichment(restarted, lease)).changed, 0);
    assert.deepEqual(restarted.state.artists, snapshot.artists);
  },
);
test("protects nonempty values, provenance on empty fields and manual/admin intent", async () => {
  const db = database();
  db.state.artists[0].origin = "Reviewed origin";
  db.state.artists[0].provenance = [{ ...proof("genres"), position: 10 }];
  db.state.adminValues = { links: [] };
  const result = await publishArtistEnrichment(db, lease);
  assert.equal(result.changed, 1);
  assert.deepEqual(
    result.reviews.map((r) => r.field),
    ["origin", "genres", "links"],
  );
  assert.equal(db.state.artists[0].origin, "Reviewed origin");
  assert.deepEqual(db.state.artists[0].genres, []);
  assert.deepEqual(db.state.artists[0].links, []);
  const protectedIdentity = database();
  protectedIdentity.state.decisions = [{ field: "identities" }];
  assert.equal((await publishArtistEnrichment(protectedIdentity, lease)).changed, 0);
});
test("persists ambiguity and identity conflicts without canonical changes", async () => {
  for (const mutate of [
    (db) =>
      db.state.artists.push({ ...db.state.artists[0], id: "duplicate", slug: "different-slug" }),
    (db) => {
      db.state.artists[0].identityState = "AMBIGUOUS";
    },
    (db) => {
      db.state.artists[0].identityState = "LINKED";
    },
    (db) => {
      db.state.artists[0].identities = [
        { provider: "musicbrainz", externalId: otherId, artistId: "canonical" },
      ];
    },
    (db) =>
      db.state.artists.push({
        ...db.state.artists[0],
        id: "other",
        slug: "other",
        name: "Other",
        identities: [{ provider: "musicbrainz", externalId: id, artistId: "other" }],
      }),
    (db) => {
      delete db.state.payload.cache.synthetic;
    },
    (db) => {
      db.state.payload.result.manualReview = [
        { slug: "synthetic", name: "Synthetic Artist", reason: "multiple_exact_matches" },
      ];
    },
  ]) {
    const db = database();
    mutate(db);
    const before = structuredClone(db.state.artists);
    const result = await publishArtistEnrichment(db, lease);
    assert.equal(result.changed, 0);
    assert.ok(result.reviews.length);
    assert.deepEqual(db.state.artists, before);
    assert.deepEqual(db.state.payload.publication.reviews, result.reviews);
  }
});
test("expired/reclaimed lease fails before writes; expiry during commit rolls back everything", async () => {
  for (const field of ["lease", "finalLease"]) {
    const db = database();
    db.state[field] = false;
    const before = structuredClone(db.state);
    await assert.rejects(publishArtistEnrichment(db, lease), /lease lost/);
    assert.deepEqual(db.state, before);
  }
});
test("bad result version and oversized batch fail closed", async () => {
  const db = database();
  db.state.payload.result.schemaVersion = 2;
  await assert.rejects(publishArtistEnrichment(db, lease), /invalid_persisted_evidence/);
  const big = database();
  const p = big.state.payload.result.profiles.synthetic;
  big.state.payload.result.profiles = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`slug-${i}`, p]),
  );
  await assert.rejects(publishArtistEnrichment(big, lease), /bound/);
  const bytes = database();
  bytes.state.payload.cache.unused = "x".repeat(10_000_001);
  await assert.rejects(publishArtistEnrichment(bytes, lease), /byte bound/);
});
test("receipt is invalidated by changed, absent, truncated or ambiguous search evidence", async () => {
  for (const mutate of [
    (p) => {
      delete p.cache;
    },
    (p) => {
      delete p.cache.synthetic.count;
    },
    (p) => {
      p.cache.synthetic.count = 10;
    },
    (p) => {
      p.cache.synthetic.artists.push({ id: otherId, name: "Synthetic Artist" });
      p.cache.synthetic.count = 2;
    },
  ]) {
    const db = database();
    await publishArtistEnrichment(db, lease);
    mutate(db.state.payload);
    const before = structuredClone(db.state.artists);
    const receipt = await publishArtistEnrichment(db, lease);
    assert.equal(receipt.changed, 0);
    assert.ok(receipt.reviews.length);
    assert.equal(receipt.repeated, undefined);
    assert.deepEqual(db.state.artists, before);
  }
});

function workerOptions(db, fetchSearch, saveHook) {
  return {
    database: db,
    store: {
      ...lease,
      payload: structuredClone(db.state.payload),
      async save(payload) {
        db.state.payload = JSON.parse(JSON.stringify(payload));
        await saveHook?.(db.state.payload);
      },
    },
    fetchSearch,
    pause: async () => {},
    now: () => new Date("2026-10-06T00:00:00.000Z"),
  };
}

const unexpectedFetch = async () => {
  throw new Error("unexpected fetch");
};

test("a run continues after an interruption without a second request", async () => {
  const db = database();
  db.state.payload = { spotifyStatsRun: { updated: 1 } };
  let requests = 0;
  await assert.rejects(
    runEnrichment(
      workerOptions(
        db,
        async () => {
          requests++;
          return fixture().search;
        },
        () => {
          throw new Error("synthetic process interruption");
        },
      ),
    ),
    /interruption/,
  );
  assert.ok(db.state.payload.cache.synthetic);
  assert.equal(db.state.artists[0].identities.length, 0);
  const next = await runEnrichment(workerOptions(db, unexpectedFetch));
  assert.equal(requests, 1);
  assert.equal(next.failed, 0);
  assert.equal(db.state.artists[0].identities.length, 1);
  assert.equal(db.state.checks.synthetic.enrichmentReason, null);
  assert.equal(
    db.state.checks.synthetic.enrichmentCheckedAt.toISOString(),
    "2026-10-06T00:00:00.000Z",
  );
  assert.deepEqual(db.state.payload.spotifyStatsRun, { updated: 1 });
  const { artists, checks, audits } = structuredClone(db.state);
  await runEnrichment(workerOptions(db, unexpectedFetch));
  assert.deepEqual([db.state.artists, db.state.checks, db.state.audits], [artists, checks, audits]);
});

test("a failed artist does not stop the batch and is requested again in the next run", async () => {
  const db = database();
  db.state.payload = {};
  db.state.artists.push({ ...fixture().artist, id: "other", slug: "other", name: "Other" });
  // The key of this artist looks like a credential, so its evidence is refused.
  db.state.artists.push({ ...fixture().artist, id: "token", slug: "token", name: "Token" });
  const summary = await runEnrichment(
    workerOptions(db, async (name) => {
      if (name === "Other") throw new Error("network failed");
      return name === "Token" ? { count: 0, artists: [] } : fixture().search;
    }),
  );
  assert.equal(summary.checked, 2);
  assert.equal(summary.failed, 1);
  assert.equal(db.state.artists[0].identities.length, 1);
  assert.equal(db.state.checks.token.enrichmentReason, "invalid_provider_evidence");
  assert.equal(db.state.checks.other, undefined);
  assert.deepEqual(db.state.payload.enrichmentRun.failedChecks, {
    other: "2026-10-06T00:00:00.000Z",
  });
  assert.doesNotMatch(JSON.stringify(db.state), /network failed/);
  const names = [];
  await runEnrichment(
    workerOptions(db, async (name) => {
      names.push(name);
      return { count: 0, artists: [] };
    }),
  );
  assert.deepEqual(names, ["Other"]);
  assert.equal(db.state.checks.other.enrichmentReason, "no_exact_match");
  assert.deepEqual(db.state.payload.enrichmentRun.failedChecks, {});
});

test("a resolved artist is checked again after 90 days and an unresolved one after 30", async () => {
  for (const [firstSearch, days] of [
    [fixture().search, 90],
    [{ count: 0, artists: [] }, 30],
  ]) {
    const db = database();
    db.state.payload = {};
    const searches = [firstSearch, fixture().search];
    const checkOn = (day) =>
      runEnrichment({
        ...workerOptions(db, async () => searches.shift()),
        now: () => new Date(Date.UTC(2026, 0, 1 + day)),
      });
    await checkOn(0);
    await checkOn(days - 1);
    assert.equal(searches.length, 1);
    await checkOn(days);
    assert.equal(searches.length, 0);
    // The repeated check publishes the new answer.
    assert.equal(db.state.artists[0].identities.length, 1);
    assert.equal(db.state.checks.synthetic.enrichmentReason, null);
  }
});

test("the worker waits as long as MusicBrainz asks, also in later runs", async (t) => {
  const db = database();
  db.state.payload = {};
  db.state.artists.push({ ...fixture().artist, id: "other", slug: "other", name: 'The "Other"' });
  const responses = [
    new Response(null, { status: 503, headers: { "retry-after": "20" } }),
    Response.json(fixture().search),
    new Response(null, { status: 429, headers: { "retry-after": "7200" } }),
    Response.json({ count: 0, artists: [] }),
  ];
  const queries = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    queries.push(new URL(url).searchParams.get("query"));
    return responses.shift();
  });
  const pauses = [];
  const runAt = (hour) =>
    runEnrichment({
      ...workerOptions(db),
      pause: async (ms) => pauses.push(ms),
      now: () => new Date(Date.UTC(2026, 9, 6, hour)),
    });
  const first = await runAt(0);
  assert.deepEqual(pauses, [20_000, 1100]);
  assert.equal(first.checked, 1);
  assert.equal(first.pausedUntil, "2026-10-06T02:00:00.000Z");
  const second = await runAt(1);
  assert.equal(queries.length, 3);
  assert.equal(second.deferred, 1);
  assert.equal((await runAt(2)).checked, 1);
  assert.deepEqual(queries, [
    'artist:"Synthetic Artist"',
    'artist:"Synthetic Artist"',
    'artist:"The \\"Other\\""',
    'artist:"The \\"Other\\""',
  ]);
});

test("a short Retry-After on every attempt delays the next artist but does not end the run", async (t) => {
  const db = database();
  db.state.payload = {};
  db.state.artists.push({ ...fixture().artist, id: "other", slug: "other", name: "Other" });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () =>
    ++requests <= 4
      ? new Response(null, { status: 503, headers: { "retry-after": "6" } })
      : Response.json({ count: 0, artists: [] }),
  );
  const pauses = [];
  const summary = await runEnrichment({
    ...workerOptions(db),
    pause: async (ms) => pauses.push(ms),
  });
  assert.equal(requests, 5);
  assert.deepEqual(pauses, [6000, 6000, 8000, 6000]);
  assert.deepEqual(
    [summary.checked, summary.failed, summary.deferred, summary.pausedUntil],
    [1, 1, 0, null],
  );
  assert.equal(db.state.checks.synthetic, undefined);
  assert.equal(db.state.checks.other.enrichmentReason, "no_exact_match");
});

test("a link from the Spotify identity job counts only for the same MusicBrainz artist", async () => {
  for (const [linkedUrl, reason] of [
    [url, null],
    [`https://musicbrainz.org/artist/${otherId}`, "protected_field"],
  ]) {
    const db = database();
    db.state.artists[0].identityState = "LINKED";
    db.state.artists[0].provenance = [
      { field: "spotifyIdentity", source: "musicbrainz", url: linkedUrl, position: 0 },
    ];
    await publishArtistEnrichment(db, lease);
    assert.equal(db.state.checks.synthetic.enrichmentReason, reason);
    assert.equal(db.state.artists[0].identities.length, reason ? 0 : 1);
    assert.deepEqual(db.state.artists[0].genres, reason ? [] : ["metal"]);
  }
});

const spotifyId = "0123456789abcdefABCDEF";
const spotifyUrl = `https://open.spotify.com/artist/${spotifyId}`;
/** A linked artist whose search by name has failed one day before the run. */
function linkedDatabase(enrichmentReason = "multiple_exact_matches") {
  const db = database();
  db.state.payload = {};
  Object.assign(db.state.artists[0], {
    identityState: "LINKED",
    identities: [{ provider: "spotify", externalId: spotifyId, position: 0 }],
    links: [{ label: "Spotify", source: "spotify", url: spotifyUrl, verified: true, position: 0 }],
  });
  db.state.checks.synthetic = {
    enrichmentCheckedAt: new Date("2026-10-05T00:00:00.000Z"),
    enrichmentReason,
  };
  return db;
}
const relation = (artistId, name, ended = false) => ({
  type: "free streaming",
  ended,
  artist: { id: artistId, name },
});
const musicBrainzArtist = {
  id,
  name: "Synthetic Artist",
  aliases: [{ name: "Synthetic", locale: null }],
  area: { name: "Germany", "sort-name": "Germany" },
  "begin-area": null,
  tags: [{ name: "metal", count: 2 }],
};
const storedIdentity = (db) =>
  db.state.artists[0].identities.find(({ provider }) => provider === "musicbrainz")?.externalId;

test("the verified Spotify address finds the MusicBrainz artist without a search by name", async () => {
  for (const reason of ["truncated_provider_search", "multiple_exact_matches", "no_exact_match"]) {
    const db = linkedDatabase(reason);
    const requests = [];
    const pauses = [];
    const summary = await runEnrichment({
      ...workerOptions(db, unexpectedFetch),
      pause: async (ms) => pauses.push(ms),
      fetchAddress: async (address) => {
        requests.push(address);
        const other = relation(otherId, "Former owner", true);
        const paid = { ...relation(id, "Synthetic Artist"), type: "streaming" };
        return { relations: [other, paid, relation(id, "Synthetic Artist")] };
      },
      fetchArtist: async (artistId) => {
        requests.push(artistId);
        return musicBrainzArtist;
      },
    });
    assert.deepEqual(requests, [spotifyUrl, id]);
    assert.deepEqual(pauses, [1100]);
    assert.equal(summary.changed, 3);
    assert.equal(storedIdentity(db), id);
    assert.equal(db.state.artists[0].origin, "Germany");
    assert.deepEqual(db.state.artists[0].genres, ["metal"]);
    assert.equal(db.state.checks.synthetic.enrichmentReason, null);
    assert.deepEqual(db.state.audits[0].metadata.applied, [
      { slug: "synthetic", fields: ["identity", "origin", "genres"], spotifyAddress: spotifyUrl },
    ]);
  }
});

test("a doubtful answer for the Spotify address leaves the artist unresolved with its reason", async () => {
  for (const [relations, artist, reason] of [
    [
      [relation(id, "Synthetic Artist"), relation(otherId, "Synthetic Artist")],
      null,
      "multiple_spotify_address_artists",
    ],
    [
      [relation(id, "Synthetic Artist"), relation(otherId, "Someone Else")],
      null,
      "multiple_spotify_address_artists",
    ],
    [
      [relation(id, "Someone Else")],
      { ...musicBrainzArtist, name: "Someone Else", aliases: [] },
      "spotify_address_other_name",
    ],
  ]) {
    const db = linkedDatabase();
    const answers = {
      fetchAddress: async () => ({ relations }),
      fetchArtist: async () => artist ?? unexpectedFetch(),
    };
    await runEnrichment({ ...workerOptions(db, unexpectedFetch), ...answers });
    assert.equal(storedIdentity(db), undefined);
    assert.equal(db.state.checks.synthetic.enrichmentReason, reason);
    assert.equal(db.state.audits[0].evidence.reviewSearches.synthetic.resource, spotifyUrl);
    // The answer counts for 30 days.
    const next = await runEnrichment({
      ...workerOptions(db, unexpectedFetch),
      fetchAddress: unexpectedFetch,
    });
    assert.equal(next.failed, 0);
  }
});

test("the publication refuses an address of several artists, also when one name fits", async () => {
  const db = linkedDatabase();
  const { payload } = fixture();
  const { artists } = payload.cache.synthetic;
  artists.push({ id: otherId, name: "Someone Else" });
  payload.cache.synthetic = { resource: spotifyUrl, count: 2, artists };
  db.state.payload = payload;
  await publishArtistEnrichment(db, lease);
  assert.equal(storedIdentity(db), undefined);
  assert.equal(db.state.checks.synthetic.enrichmentReason, "multiple_spotify_address_artists");
});

test("MusicBrainz does not know the Spotify address: the search by name runs once", async (t) => {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (requested) => {
    urls.push(String(requested));
    return String(requested).includes("/ws/2/url")
      ? new Response("{}", { status: 404 })
      : Response.json({ count: 200, artists: [] });
  });
  const db = linkedDatabase();
  const { fetchSearch: _, ...options } = workerOptions(db);
  const summary = await runEnrichment(options);
  assert.equal(summary.failed, 0);
  assert.deepEqual(
    urls.map((requested) => new URL(requested).pathname),
    ["/ws/2/url", "/ws/2/artist/"],
  );
  assert.equal(new URL(urls[0]).searchParams.get("resource"), spotifyUrl);
  assert.equal(db.state.checks.synthetic.enrichmentReason, "unknown_spotify_address");
  const { fetchSearch: __, ...later } = workerOptions(db);
  await runEnrichment(later);
  assert.equal(urls.length, 2);
});

test("an outage of the address lookup is no check, and the artist stays due", async () => {
  const db = linkedDatabase();
  const outage = { fetchAddress: unexpectedFetch };
  const summary = await runEnrichment({ ...workerOptions(db, unexpectedFetch), ...outage });
  assert.deepEqual([summary.failed, summary.checked], [1, 0]);
  assert.equal(db.state.checks.synthetic.enrichmentReason, "multiple_exact_matches");
  assert.ok(db.state.payload.enrichmentRun.failedChecks.canonical);
});

test("the address counts only for the present Spotify identity and a free MusicBrainz artist", async () => {
  const answers = {
    fetchAddress: async () => ({ relations: [relation(id, "Synthetic Artist")] }),
    fetchArtist: async () => musicBrainzArtist,
  };
  for (const [change, reason] of [
    [
      ([artist]) => {
        artist.identities[0].externalId = "F".repeat(22);
        artist.links[0].url = `https://open.spotify.com/artist/${"F".repeat(22)}`;
      },
      "spotify_identity_changed",
    ],
    [
      (artists) =>
        artists.push({
          ...fixture().artist,
          id: "other",
          slug: "other",
          name: "Other",
          identities: [{ provider: "musicbrainz", externalId: id }],
        }),
      "identity_conflict",
    ],
  ]) {
    const db = linkedDatabase();
    // The catalogue changes between the lookup and the publication.
    const save = () => change(db.state.artists);
    await runEnrichment({ ...workerOptions(db, unexpectedFetch, save), ...answers });
    assert.equal(storedIdentity(db), undefined);
    assert.equal(db.state.checks.synthetic.enrichmentReason, reason);
  }
});

test("imported evidence leaves the state only after its publication", async () => {
  const db = database();
  const evidence = { ...db.state.payload.result, profiles: {} };
  const importedEvidence = { hash: boundedEnrichmentEvidence(evidence), evidence };
  db.state.payload.importedEvidence = importedEvidence;
  await runEnrichment(workerOptions(db, unexpectedFetch));
  assert.deepEqual(db.state.audits[0].evidence.importedEvidence, importedEvidence);
  assert.equal(db.state.payload.importedEvidence, undefined);
  db.state.payload = { importedEvidence };
  await runEnrichment(workerOptions(db, unexpectedFetch));
  assert.deepEqual(db.state.payload.importedEvidence, importedEvidence);
});

test("a checkpoint result without cache bypasses its daily gate and obtains provider evidence", async () => {
  const db = database();
  delete db.state.payload.cache;
  let requests = 0;
  await runEnrichment(
    workerOptions(db, async () => {
      requests++;
      return fixture().search;
    }),
  );
  assert.equal(requests, 1);
  assert.equal(db.state.artists[0].identities.length, 1);
  assert.ok(
    db.state.audits[0].metadata.reviews.some((r) => r.reason === "missing_provider_search"),
  );
});

test("unsafe and oversized checkpoint evidence fails closed without writes", async () => {
  for (const mutate of [
    (flat) => {
      flat.manualReview = [
        { slug: "other", name: "Other", reason: "fetch https://user:password@example.test failed" },
      ];
    },
    (flat) => {
      flat.profiles.synthetic.links[0].url = "https://user:password@example.test";
    },
    (flat) => {
      flat.manualReview = Array(1001).fill({
        slug: "other",
        name: "Other",
        reason: "no_exact_match",
      });
    },
  ]) {
    const db = database();
    mutate(db.state.payload.result);
    const snapshot = structuredClone(db.state);
    await assert.rejects(publishArtistEnrichment(db, lease), (error) => {
      assert.match(error.message, /Unsafe|bound/);
      // The journal names the reason.
      assert.equal(jobFailureReason(error), error.message);
      return true;
    });
    assert.deepEqual(db.state, snapshot);
  }
});

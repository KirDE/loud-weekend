import { databaseOf } from "./support/prisma-client.mjs";
import { database } from "../lib/database.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { FestivalSubmissionStatus } from "@prisma/client";
import { claimOperationalState } from "../lib/catalog/operational-state.ts";
import { db } from "./support/db.ts";
import { readLastFestivalSearch } from "../lib/festival-suggestions/last-search.ts";
import { storeFestivalSuggestion } from "../lib/festival-suggestions/queue.ts";
import {
  festivalSuggestion,
  readFestivalSuggestion,
} from "../lib/festival-suggestions/suggestion.ts";
import type { WikidataFestival } from "../lib/festival-suggestions/wikidata.ts";
import type { PublicAnswer } from "../lib/public-request.ts";
import { submissionFingerprint } from "../lib/submission-fingerprint.ts";
import { findMissingFestivals } from "../scripts/find-missing-festivals.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

const key = "festival-suggestions";
const prefix = "festival-search-";
const start = Date.parse("2031-01-03T05:00:00Z");
/** Submissions cannot be deleted, so every test has its own names and addresses. */
let run = "";
const site = (label: string) => `https://${label}.${run}.example.test/`;
const nameOf = (label: string) => `${label} ${run}`;

async function removeFixtures() {
  await db.operationalState.deleteMany({ where: { key } });
  await db.festival.deleteMany({ where: { slug: { startsWith: prefix } } });
  // Suggestions of other tests must not fill the queue.
  await db.festivalSubmission.updateMany({
    where: { submitterHash: key, status: "PENDING" },
    data: { status: "REJECTED" },
  });
}
test.beforeEach(async () => {
  run = randomUUID().slice(0, 8);
  await removeFixtures();
});
test.after(async () => {
  await removeFixtures();
  await db.$disconnect();
});

const festival = (label: string, change: Partial<WikidataFestival> = {}): WikidataFestival => ({
  id: label,
  name: nameOf(label),
  aliases: [],
  countryCodes: ["DE"],
  officialUrl: site(label),
  ended: false,
  size: null,
  genres: ["black metal"],
  sourceUrl: `https://www.wikidata.org/wiki/${label}`,
  ...change,
});
const visitors = (count: number) => ({ size: { visitors: count, year: 2029 } });
const page = (text: string): PublicAnswer => ({
  status: 200,
  contentType: "text/html",
  body: `<!doctype html><title>Sample</title><main>${text}</main>`,
});

type Options = {
  days?: number;
  /** By label, or by label and path for a page below the home page. */
  pages?: Record<string, PublicAnswer>;
  onRead?: (label: string) => unknown;
  dryRun?: boolean;
  maxPages?: number;
  maxWaiting?: number;
};

/** One run. It returns the labels of the home pages that were read. Without its own page, a site names 2031. */
async function search(
  festivals: WikidataFestival[],
  { days = 0, pages = {}, onRead, dryRun = false, ...limits }: Options = {},
) {
  const read: string[] = [];
  const lease = dryRun ? undefined : await claimOperationalState(databaseOf(db), key);
  try {
    const {
      festivals: results,
      found,
      counts,
    } = await findMissingFestivals({
      database: databaseOf(db),
      lease,
      festivals,
      now: new Date(start + days * 86_400_000),
      requestPage: async (url) => {
        const { hostname, pathname } = new URL(url);
        if (pathname === "/robots.txt") return { status: 404 };
        const [label] = hostname.split(".");
        read.push(label);
        await onRead?.(label);
        return pages[label + pathname] ?? pages[label] ?? page("See you in 2031");
      },
      ...limits,
    });
    assert.equal(
      Object.values(counts).reduce((sum, count) => sum + count, 0),
      found,
    );
    const outcomes = Object.fromEntries(results.map(({ name, outcome }) => [name, outcome]));
    return { read, results, counts, of: (label: string) => outcomes[nameOf(label)] };
  } finally {
    await lease?.release();
  }
}
const suggested = () =>
  db.festivalSubmission.findMany({
    where: { submitterHash: key, name: { endsWith: run } },
    include: { audit: true },
  });
const storedState = () => db.operationalState.findUnique({ where: { key } });

function submit(
  label: string,
  status: FestivalSubmissionStatus,
  audit: { action: string; detail: object }[],
) {
  return db.festivalSubmission.create({
    data: {
      publicReference: `${label}-${run}`,
      fingerprint: randomUUID(),
      name: nameOf(label),
      editionYear: 2019,
      officialUrl: site(label),
      submitterHash: run,
      status,
      audit: { create: audit.map((entry, index) => ({ ...entry, createdAt: new Date(index) })) },
    },
  });
}
const fromForm = { action: "SUBMITTED", detail: { source: "public-form" } };
const fromAgent = { action: "APPROVED", detail: { source: "festival-onboarding" } };
const staged = (alias: string) => {
  const official = { officialUrl: site(alias), evidenceUrl: site(alias) };
  const names = { slug: "sample", name: "Sample Fest", aliases: [nameOf(alias)] };
  const detail = { ...names, ...official, countryCode: "DE", excerpt: "Sample Fest 2019" };
  return { action: "NEW_FESTIVAL_STAGED", detail };
};
const addFestival = (label: string) =>
  db.festival.create({
    data: {
      slug: prefix + run,
      name: nameOf(label),
      country: "Germany",
      countryCode: "DE",
      officialUrl: `${site(label)}festival/`,
      genres: [],
    },
  });

test("every festival has one outcome, and only the new one waits in the queue", async () => {
  await addFestival("known");
  await submit("waiting", "PENDING", [fromForm]);
  await submit("rejected", "REJECTED", [fromForm]);
  const outcomes = {
    ended: festival("ended", { ended: true }),
    noOfficialSite: festival("nowhere", { officialUrl: null }),
    known: festival("known"),
    waiting: festival("waiting"),
    rejected: festival("rejected"),
    belowThreshold: festival("small", visitors(9_999)),
    silent: festival("silent", visitors(10_000)),
    unreadable: festival("closed", visitors(10_000)),
    new: festival("fresh", { aliases: [nameOf("Fresh Open Air")], ...visitors(30_000) }),
    deferred: festival("later"),
  };
  const festivals = Object.values(outcomes);
  const pages = {
    silent: page("Thanks for 2030"),
    closed: { status: 403 },
    fresh: page(`Fresh Open Air ${run}: 4-6 July 2031`),
  };
  const catalogue = () => Promise.all([db.festival.count(), db.festivalEdition.count()]);
  const before = await catalogue();

  const dry = await search(festivals, { pages, maxPages: 3, dryRun: true });
  assert.equal(await storedState(), null);
  assert.equal(await readLastFestivalSearch(database), null);
  assert.equal((await suggested()).length, 0);
  const real = await search(festivals, { pages, maxPages: 3 });
  for (const { counts, results, read } of [dry, real]) {
    assert.deepEqual(counts, Object.fromEntries(Object.keys(outcomes).map((name) => [name, 1])));
    for (const [outcome, { name }] of Object.entries(outcomes))
      assert.equal(results.find((result) => result.name === name)?.outcome, outcome);
    assert.deepEqual(read, ["fresh", "silent", "closed"], "the largest festival comes first");
  }
  assert.deepEqual((await readLastFestivalSearch(database))?.counts, real.counts);

  const [submission, ...others] = await suggested();
  assert.equal(others.length, 0);
  assert.equal(submission.status, "PENDING");
  assert.equal(submission.editionYear, 2031);
  assert.deepEqual(readFestivalSuggestion(submission.audit), {
    festival: {
      slug: `fresh-${run}`,
      name: nameOf("fresh"),
      aliases: [nameOf("Fresh Open Air")],
      countryCode: "DE",
      officialUrl: site("fresh"),
    },
    countryCodes: ["DE"],
    editionYear: 2031,
    edition: {
      url: site("fresh"),
      startDate: "2031-07-04",
      endDate: "2031-07-06",
      excerpt: `Fresh Open Air ${run}: 4-6 July 2031`,
    },
    genres: ["black metal"],
    size: { visitors: 30_000, year: 2029 },
    sourceUrl: "https://www.wikidata.org/wiki/fresh",
  });
  assert.deepEqual(await catalogue(), before);
});

test("a known festival is found by its domain, name or other name, whatever the year", async () => {
  await addFestival("Knówn Open-Air");
  await submit("Original", "APPROVED", [
    fromForm,
    staged("Former"),
    {
      action: "EDITION_LINKED",
      detail: { editionId: randomUUID(), slug: prefix + run, year: 2019 },
    },
  ]);
  await submit("Unlinked", "APPROVED", [fromAgent, staged("Shortname")]);
  await submit("Refused", "REJECTED", [fromAgent]);
  await submit("Visitor", "REJECTED", [fromForm]);
  const officialUrl = `${site("visitor")}en/`;
  const { of, counts } = await search(
    [
      festival("Known openair Festival"),
      festival("Original"),
      festival("Another", { aliases: [nameOf("Former")] }),
      festival("Shortname"),
      festival("Refused"),
      // Visitors can enter any name, so their submissions count only by address.
      festival("by address", { officialUrl }),
      festival("Visitor", { officialUrl: site("elsewhere") }),
    ].map((entry) => ({ ...entry, officialUrl: entry.officialUrl!.replaceAll(" ", "-") })),
  );
  assert.equal(of("Shortname"), "waiting");
  assert.equal(of("by address"), "rejected");
  assert.equal(of("Visitor"), "new");
  assert.deepEqual([counts.known, counts.waiting, counts.rejected], [3, 1, 2]);
});

test("a suggestion names contradicting countries and leaves the country of the festival open", async () => {
  await search([festival("border", { countryCodes: ["HU", "PL"] })]);
  const suggestion = readFestivalSuggestion((await suggested())[0].audit)!;
  assert.deepEqual(suggestion.countryCodes, ["HU", "PL"]);
  assert(!("countryCode" in suggestion.festival));
});

test("a rejected suggestion stays away, and a page is read again only after 60 days", async () => {
  const festivals = [festival("fresh", { aliases: [nameOf("Other")] }), festival("silent")];
  const pages = { silent: page("Thanks for 2030") };
  assert.deepEqual((await search(festivals, { pages })).read, ["fresh", "silent"]);
  const early = await search(festivals, { pages, days: 59 });
  assert.deepEqual([early.read, early.of("fresh"), early.of("silent")], [[], "waiting", "silent"]);

  const [{ id }] = await suggested();
  await db.festivalSubmission.update({ where: { id }, data: { status: "REJECTED" } });
  const again = [
    festival("fresh"),
    festival("another", { name: nameOf("OTHER Festival") }),
    festival("renamed", { officialUrl: `${site("fresh")}en/` }),
    festival("silent"),
  ];
  const late = await search(again, { days: 60 });
  assert.deepEqual([late.read, late.counts.rejected, late.counts.new], [["silent"], 3, 1]);
});

test("a look at a page counts for its address, not for the entry in the open data", async () => {
  const pages = { moved: page("Thanks for 2030"), shared: { status: 403 } };
  const twin = festival("twin", { officialUrl: site("shared") });
  const first = await search([festival("moved"), festival("shared"), twin], { pages });
  assert.deepEqual([first.read, first.of("twin")], [["moved", "shared"], "unreadable"]);
  assert.deepEqual((await search([twin], { pages, days: 1 })).read, []);

  // The festival is missing in the open data for some days, or it is too small there.
  assert.equal((await search([festival("moved", visitors(10))], { days: 1 })).counts.silent, 0);
  assert.equal((await search([festival("other")], { days: 2 })).counts.new, 1);
  const back = await search([festival("moved")], { pages, days: 3 });
  assert.deepEqual([back.read, back.of("moved")], [[], "silent"]);

  const corrected = festival("moved", { officialUrl: site("corrected") });
  const second = await search([corrected], { pages, days: 4 });
  assert.deepEqual([second.read, second.of("moved")], [["corrected"], "new"]);
});

test("one festival that cannot become a suggestion does not stop the search", async () => {
  // Every "ß" becomes two letters, so the address of the festival page would be too long.
  const longName = `${"Groß ".repeat(18)}${run}`;
  const far = `/${"a".repeat(500)}`;
  const pages = { far: { status: 301, location: far }, [`far${far}`]: page("See you in 2031") };
  const { counts, of } = await search(
    [festival("far"), festival("long", { name: longName }), festival("other")],
    { pages },
  );
  assert.deepEqual([of("far"), of("other"), counts.new], ["unreadable", "new", 2]);
  const long = (await suggested()).find(({ name }) => name === longName)!;
  assert.equal(readFestivalSuggestion(long.audit)?.festival.slug, "long");
});

test("a run reads no new page after an hour", async (t) => {
  const end = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: end - 3_600_000 });
  const onRead = () => t.mock.timers.setTime(end);
  const { read, counts } = await search([festival("slow"), festival("next")], { onRead });
  assert.deepEqual([read, counts.new, counts.deferred], [["slow"], 1, 1]);
});

test("a run that has lost its lease stores nothing more", async () => {
  const festivals = [
    festival("silent", visitors(20_000)),
    festival("first", visitors(15_000)),
    festival("second"),
  ];
  const pages = { silent: page("Thanks for 2030") };
  await search([]);
  const { payload } = (await storedState())!;
  let next: Awaited<ReturnType<typeof claimOperationalState>> | undefined;
  const onRead = async (label: string) => {
    if (label !== "second") return;
    await db.operationalState.update({ where: { key }, data: { leaseExpiresAt: new Date(0) } });
    next = await claimOperationalState(databaseOf(db), key);
  };
  try {
    await assert.rejects(search(festivals, { pages, onRead }), /Operational state lease lost/);
    assert.deepEqual(
      (await suggested()).map(({ name }) => name),
      [nameOf("first")],
    );
    const state = await storedState();
    assert.equal(state?.leaseOwner, next?.owner);
    // The page that was already read keeps its check next to the numbers of the last finished run.
    const checkedAt = new Date(start).toISOString();
    const checks = { [site("silent")]: { checkedAt, outcome: "silent" } };
    assert.deepEqual(state?.payload, { ...(payload as object), checks });
  } finally {
    await next?.release();
  }
});

test("the queue and the run have a limit, and the next run goes on with the others", async () => {
  const festivals = [
    festival("unknown"),
    festival("second", visitors(40_000)),
    festival("first", visitors(50_000)),
    // The open data can have two entries for one festival.
    festival("twin", { ...visitors(45_000), officialUrl: site("first") }),
  ];
  const full = await search(festivals, { maxWaiting: 1 });
  assert.deepEqual([full.read, full.of("twin"), full.counts.deferred], [["first"], "waiting", 2]);
  assert.deepEqual((await search(festivals, { maxWaiting: 1 })).read, []);
  assert.deepEqual((await search(festivals, { maxPages: 1 })).read, ["second"]);
  assert.deepEqual((await search(festivals)).read, ["unknown"]);
  assert.equal((await suggested()).length, 3);
});

test("an entry that arrives during the search is not stored twice", async (t) => {
  const twin = festival("twin", { officialUrl: site("arrived") });
  const { read, counts } = await search([festival("arrived"), twin], {
    onRead: (label) => submit(label, "PENDING", [fromForm]),
  });
  assert.deepEqual([read, counts.waiting], [["arrived"], 2]);

  const lease = await claimOperationalState(databaseOf(db), key);
  t.after(lease.release);
  const suggestion = (label: string, editionYear: number) =>
    festivalSuggestion.parse({
      festival: {
        slug: `${label}-${run}`,
        name: nameOf(label),
        countryCode: "DE",
        officialUrl: site(label),
      },
      countryCodes: ["DE"],
      editionYear,
      edition: { url: site(label) },
      genres: ["metal"],
      size: null,
      sourceUrl: "https://www.wikidata.org/wiki/Q1",
    });
  const parallel = await Promise.all(
    [2031, 2032].map((year) =>
      storeFestivalSuggestion(database, lease, suggestion("parallel", year)),
    ),
  );
  assert.deepEqual(parallel.map(({ state }) => state).sort(), ["new", "waiting"]);

  // The public form accepts a port. The search cannot compare such an address, the fingerprint is the same.
  const { id, publicReference } = await submit("port", "REJECTED", [fromForm]);
  const officialUrl = site("port").replace(".test/", ".test:8443/");
  const fingerprint = submissionFingerprint(nameOf("port"), 2031, officialUrl);
  await db.festivalSubmission.update({ where: { id }, data: { officialUrl, fingerprint } });
  assert.deepEqual(await storeFestivalSuggestion(database, lease, suggestion("port", 2031)), {
    state: "rejected",
    match: publicReference,
  });
});

test("the script runs alone, prints its report and names the reason of a failure", async () => {
  const recorded = readFileSync("tests/fixtures/wikidata-festivals-20261231.json", "utf8");
  const answer = JSON.parse(recorded);
  // Only an ended festival, so no official page is requested.
  answer.results.bindings = answer.results.bindings.filter(({ festival }: any) =>
    festival.value.endsWith("/Q136932083"),
  );
  const start = (args: string[], body = JSON.stringify(answer), status = 200) => {
    const preload = `globalThis.fetch = async () =>
      new Response(${JSON.stringify(body)}, { status: ${status} })`;
    return spawnSync(
      process.execPath,
      [
        `--import=data:text/javascript,${encodeURIComponent(preload)}`,
        "scripts/find-missing-festivals.ts",
        ...args,
      ],
      { encoding: "utf8" },
    );
  };
  const dry = start(["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.partialDeepStrictEqual(JSON.parse(dry.stdout), { found: 1, counts: { ended: 1 } });
  assert.equal(await storedState(), null);
  assert.equal(start([]).status, 0);
  const state = (await storedState())!;
  assert.partialDeepStrictEqual(state, { payload: { counts: { ended: 1 } }, leaseOwner: null });

  const failed = start([], "", 429);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^Festival search failed: wikidata_http_429$/m);
  assert.deepEqual((await storedState())!.payload, state.payload);
  const lease = await claimOperationalState(databaseOf(db), key);
  assert.match(start([]).stderr, /Operational task already running/);
  await lease.release();
  assert.match(start(["--dryrun"]).stderr, /ERR_PARSE_ARGS/);
});

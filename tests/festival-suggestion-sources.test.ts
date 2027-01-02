import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { readUpcomingEdition } from "../lib/festival-suggestions/official-page.ts";
import { suggestedSlug } from "../lib/festival-suggestions/suggestion.ts";
import {
  fetchWikidataFestivals,
  readWikidataFestivals,
} from "../lib/festival-suggestions/wikidata.ts";
import { type PublicAnswer, requestPublic } from "../lib/public-request.ts";

/** Eight festivals of the answer of 2026-12-31, unchanged. Wikidata is CC0. */
const recorded = readFileSync("tests/fixtures/wikidata-festivals-20261231.json", "utf8");
const statement = (fact: string, value: string, more = {}) => ({
  festival: { value: "http://www.wikidata.org/entity/Q1" },
  fact: { value: fact },
  value: { value, "xml:lang": "en" },
  ...more,
});
const readOne = (...statements: object[]) =>
  readWikidataFestivals({
    results: {
      bindings: [statement("country", "DE"), statement("label", "Sample Fest"), ...statements],
    },
  })[0];

test("the recorded answer of Wikidata becomes one entry for each festival", () => {
  const now = new Date("2026-12-31T00:00:00Z");
  const festivals = readWikidataFestivals(JSON.parse(recorded), now);
  assert.deepEqual(
    festivals.map(({ name, countryCodes, officialUrl, ended, size }) => [
      name,
      countryCodes.join(),
      officialUrl,
      ended,
      size,
    ]),
    [
      ["Aitoon Kirkastusjuhlat", "FI", "https://www.kirkkarit.com/", false, null],
      ["Rock am Hafen", "DE", "https://rock-am-hafen.de/", false, { visitors: 5000, year: 2023 }],
      ["Sørøyrocken", "NO", "https://www.soroyrocken.no/", true, null],
      [
        "Rock am Ring",
        "DE",
        "https://www.rock-am-ring.com/",
        false,
        { visitors: 90000, year: 2015 },
      ],
      ["Metal Mania", "ES", null, true, null],
      ["Metalfest", "AT,CH,CZ,DE,HR,IT,PL", "https://www.metalfest.eu/", false, null],
      ["Surfer Joe Summer Festival", "IT", null, false, null],
      ["Mystic Festival", "PL", "https://mysticfestival.pl/", false, null],
    ],
  );
  const [aitoon, , , ring] = festivals;
  assert.deepEqual(aitoon.genres, ["rock festival"]);
  assert.equal(ring.sourceUrl, "https://www.wikidata.org/wiki/Q160109");
  assert.deepEqual(ring.genres, ["rock music"]);
  assert(ring.aliases.includes("Rock im Park"));
  assert(!ring.aliases.some((name) => /\p{sc=Hangul}/u.test(name)));
});

test("unclear facts of Wikidata stay unknown", () => {
  const unknown = "http://www.wikidata.org/.well-known/genid/2031a";
  assert.equal(readOne(statement("website", unknown)).officialUrl, null);
  assert.equal(readOne(statement("website", "https://www.facebook.com/fest")).officialUrl, null);
  const websites = (...urls: string[]) =>
    readOne(...urls.map((url) => statement("website", url))).officialUrl;
  const main = "https://fest.example/en/home";
  assert.equal(websites(main, "https://en.fest.example/"), main);
  assert.equal(websites(main, "https://www.fest.example/"), "https://www.fest.example/");
  assert.equal(websites("https://fest.example/", "https://other.example/"), null);
  assert.equal(readOne(statement("size", unknown)).size, null);
  assert.deepEqual(readOne(statement("size", "7000", { date: { value: unknown } })).size, {
    visitors: 7000,
  });
  assert.equal(readOne(statement("end", unknown)).ended, true);
  assert.equal(readOne(statement("end", "2999-01-01T00:00:00Z")).ended, false);
  assert.throws(() => readWikidataFestivals({ results: { bindings: [] } }), {
    message: "wikidata_empty",
  });
});

test("one request asks the query service, and an error names the status", async (t) => {
  const requests: Request[] = [];
  const answers = [new Response(recorded), new Response(null, { status: 429 })];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(new Request(url, init));
    return answers.shift() ?? Promise.reject(new TypeError("fetch failed"));
  });
  assert.equal((await fetchWikidataFestivals()).length, 8);
  await assert.rejects(fetchWikidataFestivals(), { message: "wikidata_http_429" });
  await assert.rejects(fetchWikidataFestivals(), { message: "wikidata_unavailable" });
  assert.equal(requests.length, 3);
  assert.match(requests[0].headers.get("user-agent")!, /https:\/\/loudweekend\.eu\//);
  const query = new URLSearchParams(await requests[0].text()).get("query")!;
  assert.equal(query.split("SELECT DISTINCT ?festival ?countryCode").length - 1, 7);
});

test("a name without Latin letters or with a slug that is too long leaves it to the host", () => {
  for (const [name, slug] of [
    ["Mötley Open-Air Groß", "motley-open-air-gross"],
    ["Пример 2031", "sample-fest"],
    ["Groß ".repeat(20).trim(), "sample-fest"],
  ])
    assert.equal(suggestedSlug(name, "https://www.sample-fest.example.test/en/"), slug);
});

const site = "https://fest.example/";
const robots = `${site}robots.txt`;
const www = "https://www.fest.example/";
const allowed = { status: 404 };
const march = new Date("2027-03-15T12:00:00Z");
const september = new Date("2027-09-15T12:00:00Z");
const page = (main: string, rest = ""): PublicAnswer => ({
  status: 200,
  contentType: "text/html; charset=utf-8",
  body: `<!doctype html><title>Sample Fest</title><main>${main}</main>${rest}`,
});
const redirect = (location: string): PublicAnswer => ({ status: 301, location });

/** An address without an answer fails like a lost connection. */
async function check(answers: Record<string, PublicAnswer>, now = march) {
  const read: string[] = [];
  const result = await readUpcomingEdition(site, ["Sample Fest", "Sample Open Air"], {
    now,
    request: async (url) => {
      read.push(url);
      return answers[url] ?? Promise.reject(new Error("no answer"));
    },
  });
  return { result, read };
}
const readHome = async (home: PublicAnswer, now?: Date) =>
  (await check({ [robots]: allowed, [site]: home }, now)).result;

test("the home page names the dates or only the year of the coming edition", async () => {
  const dates = { startDate: "2027-07-02", endDate: "2027-07-04" };
  const excerpt = "Sample Open Air 2–4 July 2027";
  const home = page("<h1>Sample Open Air</h1><p>2–4 July 2027</p>");
  assert.deepEqual(await readHome(home), {
    editionYear: 2027,
    edition: { url: site, ...dates, excerpt },
  });
  const named = (editionYear: number) => ({ editionYear, edition: { url: site } });
  const over = page("<p>Sample Fest 5–7 February 2027</p>");
  for (const [reason, answer, now, expected] of [
    ["year", page("See you in 2027"), march, named(2027)],
    ["this year from July", page("See you in 2027"), september, "silent"],
    ["next year", page("Thanks for 2027! See you in 2028"), september, named(2028)],
    ["dates that are over", over, march, "silent"],
    ["footer", page("Rock", "<footer>© Sample Fest 2027</footer>"), march, "silent"],
    ["hidden", page("<p hidden>2027</p><script>2027</script>"), march, "silent"],
    ["longer number", page("Call 0120275"), march, "silent"],
  ] as const)
    assert.deepEqual(await readHome(answer, now), expected, reason);
});

test("the page is read only if robots.txt allows it", async () => {
  const home = page("See you in 2027");
  const rules = (body: string) => ({ status: 200, contentType: "text/plain", body });
  for (const [reason, file, isRead] of [
    ["everybody", rules("User-agent: *\nDisallow: /"), false],
    [
      "this bot",
      rules("User-agent: *\nAllow: /\n\nUser-agent: LoudWeekendBot\nDisallow: /"),
      false,
    ],
    ["other bot", rules("User-agent: OtherBot\nDisallow: /"), true],
    ["missing", allowed, true],
    ["server error", { status: 503 }, false],
    ["no answer", undefined, false],
  ] as const) {
    const { result, read } = await check({ ...(file && { [robots]: file }), [site]: home });
    assert.deepEqual(read, isRead ? [robots, site] : [robots], reason);
    assert.equal(result === "unreadable", !isRead, reason);
  }
});

test("a redirect is followed only on the same site and with HTTPS", async () => {
  const home = page("See you in 2027");
  const moveTo = async (address: string) => {
    const moved = { [robots]: allowed, [site]: redirect(address) };
    const target = { [`${www}robots.txt`]: allowed, [address]: home };
    return (await check({ ...moved, ...target })).result;
  };
  assert.deepEqual(await moveTo(`${www}en/`), { editionYear: 2027, edition: { url: `${www}en/` } });
  // Without its query the address can show another edition, and the evidence cannot have one.
  assert.equal(await moveTo(`${www}edition?year=2027`), "unreadable");
  // The review refuses evidence from a subdomain, so a suggestion does not offer it.
  const subdomain = "https://en.fest.example/";
  for (const location of ["https://casino.example/", "http://fest.example/", subdomain, site]) {
    const { result, read } = await check({ [robots]: allowed, [site]: redirect(location) });
    assert.equal(result, "unreadable", location);
    assert(!read.some((url) => /casino|en\.fest/.test(url) || url.startsWith("http:")));
    assert(read.length <= 8);
  }
  for (const answer of [{ status: 403 }, { ...home, contentType: "application/pdf" }])
    assert.equal(await readHome(answer), "unreadable");
});

/** A literal address needs no name server. */
function answerWith(t: TestContext, headers: Record<string, string>, body: Buffer) {
  const message = Object.assign(Readable.from([body]), { statusCode: 200, headers });
  const get = t.mock.method(https, "get", (...[, , receive]: unknown[]) => {
    setImmediate(receive as (value: unknown) => void, message);
    return new EventEmitter();
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { get, message };
}

test("the size limit of a page counts after the decompression", async (t) => {
  const { message } = answerWith(t, { "content-encoding": "gzip" }, gzipSync("a".repeat(1001)));
  await assert.rejects(requestPublic("https://9.9.9.9/", { maxBytes: 1000 }), /too large/);
  assert.equal(message.destroyed, true);
});

test("a compressed page is read, and a private address is never requested", async (t) => {
  const { get } = answerWith(t, { "content-encoding": "gzip" }, gzipSync("Žaibu"));
  assert.equal((await requestPublic("https://9.9.9.9/", { maxBytes: 100 })).body, "Žaibu");
  await assert.rejects(requestPublic("https://127.0.0.1/"), /public addresses/);
  assert.equal(get.mock.callCount(), 1);
});

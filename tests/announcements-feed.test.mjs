import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import { loadRoute } from "./support/load-route.mjs";

const newest = Date.UTC(2026, 9, 20, 8);
const row = (index) => ({
  id: `publication-${index}`,
  publishedAt: new Date(newest - index * 60_000),
  fields: ["startDate", "ticketStatus", "operator-secrets"],
  slug: "rock-and-roll",
  year: 2027,
  // XML does not allow the control character. The feed must show a space instead.
  name: 'Rock & <Roll>\u000b"Öpen"',
  officialUrl: "https://festival.example.test/",
});
let published = [];
globalThis.prisma = {
  // The query ends with its LIMIT and OFFSET values.
  $queryRaw: async (_query, ...values) => published.slice(0, values.at(-2)),
  festival: { findMany: async () => [] },
};
const feedUrl = "https://loudweekend.eu/announcements/feed.xml";
const readFeed = async (headers) => {
  const { GET } = await import("../app/announcements/feed.xml/route.ts");
  return GET(new Request(feedUrl, { headers }));
};

test("the announcements page names its feed so that a feed reader finds it", async () => {
  const { generateMetadata } = await loadRoute("announcements/page.tsx", {
    "@/lib/request-language": { requestLanguage: async () => "en" },
  });
  const { alternates } = await generateMetadata({ searchParams: Promise.resolve({}) });
  assert.equal(alternates.canonical, "/announcements/");
  assert.deepEqual(alternates.types, { "application/atom+xml": feedUrl });
});

test("the feed lists the newest public changes as valid Atom entries", async () => {
  published = Array.from({ length: 60 }, (_, index) => row(index));
  const response = await readFeed();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/atom+xml; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=300");
  const body = await response.text();
  assert.doesNotMatch(body, /operator-secrets/);

  const $ = load(body, { xml: true });
  assert.equal($("feed").attr("xmlns"), "http://www.w3.org/2005/Atom");
  assert.equal($("feed > link[rel=self]").attr("href"), feedUrl);
  assert.equal($("feed > updated").text(), "2026-10-20T08:00:00.000Z");
  assert.ok($("feed > id").text() && $("feed > title").text() && $("feed > author > name").text());
  assert.equal($("entry").length, 50);
  const entry = $("entry").first();
  assert.equal(entry.find("id").text(), "tag:loudweekend.eu,2026:publication:publication-0");
  assert.equal(
    entry.find("title").text(),
    'Rock & <Roll> "Öpen" 2027: Dates updated · Ticket information updated',
  );
  assert.equal(entry.find("updated").text(), "2026-10-20T08:00:00.000Z");
  assert.equal(
    entry.find("link").attr("href"),
    "https://loudweekend.eu/festivals/rock-and-roll/2027/",
  );
});

test("an unchanged feed is not sent again, and a new change keeps the older entry ids", async () => {
  published = [row(1)];
  const first = await readFeed();
  const etag = first.headers.get("etag");
  for (const validator of [etag, `W/${etag}`, `"other", ${etag}`]) {
    const repeated = await readFeed({ "If-None-Match": validator });
    assert.equal(repeated.status, 304);
    assert.equal(repeated.headers.get("etag"), etag);
    assert.equal(await repeated.text(), "");
  }

  published = [row(0), row(1)];
  const changed = await readFeed({ "If-None-Match": etag });
  assert.equal(changed.status, 200);
  const entry = (body) => body.slice(body.lastIndexOf("<entry>"));
  assert.equal(entry(await changed.text()), entry(await first.text()));
});

test("a catalogue without published changes has no feed instead of an invented date", async () => {
  published = [];
  const response = await readFeed();
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

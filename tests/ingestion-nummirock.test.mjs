import assert from "node:assert/strict";
import test from "node:test";
import { NUMMIROCK_REVIEW } from "../lib/ingestion/adapters/nummirock.ts";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";

const source = {
  festivalSlug: "nummirock",
  editionYear: 2027,
  url: "https://www.nummirock.fi/etusivu",
  strategies: ["official_markup"],
  enabled: true,
  refreshPolicy: "daily",
};
const card = (name, year = 2027) =>
  `<li class="bandstatus headlinerX new"><a><img src="2017/images/bandit_${year}/a.png" alt="${name}"></a></li>`;
const html = `<!doctype html><head>
<title>Nummirock Metal Festival - Kesäkuu 23-26 - June 2027 - Nummijärvi-Kauhajoki-Finland</title>
<script type="application/ld+json">{"@graph":[{
  "@id":"https://www.nummirock.fi/#nummirock-2027","@type":"MusicEvent",
  "name":"Nummirock Metal Festival 2027","url":"https://www.nummirock.fi/",
  "startDate":"2027-06-23","endDate":"2027-06-26","eventStatus":"https://schema.org/EventScheduled",
  "performer":[{"name":"Stale structured credit"}],
  "offers":{"availability":"https://schema.org/InStock","url":"https://example.test/tickets"}
}]}</script></head><body class="etusivu"><section class="container BANDILOGOT">
<ul class="bandilogot_container_img">${card("Fixture &amp; Act")}${card("Another Act")}</ul></section>
<aside>${card("Unrelated act")}</aside></body>`;
const extract = (body = html, bound = source) =>
  extractFestivalCandidate(body, bound, "2026-12-02T08:00:00Z");
const published = {
  slug: source.festivalSlug,
  editionYear: 2027,
  startDate: "2027-06-23",
  endDate: "2027-06-26",
  status: "confirmed",
  headliners: ["Another Act"],
  lineup: ["Fixture & Act", "Reviewed older act"],
};

test("uses the current official grid, not stale structured credits, CSS billing or claims of stock", () => {
  const c = extract();
  assert.deepEqual([c.startDate, c.endDate], ["2027-06-23", "2027-06-26"]);
  assert.deepEqual(c.lineup, ["Fixture & Act", "Another Act"]);
  assert.equal(c.headliners, undefined);
  assert.equal(c.ticketsUrl, undefined);
  assert.equal(c.ticketStatus, undefined);
  assert.ok(c.evidence.every(({ sourceUrl }) => sourceUrl === source.url));
  const result = evaluateCandidate({ ...published, lineup: [], headliners: [], status: "tba" }, c);
  assert.equal(result.publishable, false);
  assert.ok(result.reviewReasons.includes(NUMMIROCK_REVIEW));
});

test("replay preserves billing and older acts, while a later credit requires protected review", () => {
  const replay = evaluateCandidate(published, extract());
  assert.deepEqual(replay.changes, []);
  assert.deepEqual(replay.reviewReasons, []);
  const after = evaluateCandidate(
    published,
    extract(html.replace("</ul>", card("New Act") + "</ul>")),
  );
  assert.deepEqual(
    after.changes.map(({ kind, after }) => [kind, after]),
    [["artist_added", "New Act"]],
  );
  assert.ok(after.reviewReasons.includes(NUMMIROCK_REVIEW));
});

test("rejects foreign editions, conflicting dates, duplicate credits and a cancelled event", () => {
  for (const body of [
    html.replace("June 2027", "June 2026"),
    html.replace("2027-06-26", "2027-06-28"),
    html.replace(card("Another Act"), card("Another Act", 2026)),
    html.replace(card("Another Act"), card("Fixture &amp; Act")),
    html.replace("EventScheduled", "EventCancelled"),
  ]) {
    assert.deepEqual(extract(body).evidence, []);
  }
  assert.deepEqual(extract(html, { ...source, url: "https://example.test/etusivu" }).evidence, []);
});

test("fetch binds the exact homepage and disables redirects", async () => {
  const observed = await fetchSource(source, {
    fetchImpl: async (target, options) => {
      assert.equal(target, source.url);
      assert.equal(options.redirect, "error");
      return new Response(html);
    },
  });
  assert.equal(observed.response.status, 200);
  await assert.rejects(
    fetchSource(
      { ...source, fetchUrl: "https://example.test/" },
      {
        fetchImpl: async () => assert.fail("Untrusted request"),
      },
    ),
    /Unverified Nummirock announcement/,
  );
});

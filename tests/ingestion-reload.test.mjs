import assert from "node:assert/strict";
import test from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { fetchSource } from "../lib/ingestion/fetch.ts";
import { evaluateCandidate } from "../lib/ingestion/policy.ts";
import { RELOAD_REVIEW } from "../lib/ingestion/adapters/reload.ts";

const url = "https://reload-festival.de/kreator-komplettieren-das-headliner-trio-beim-reload-2027";
const source = {
  festivalSlug: "reload-festival",
  editionYear: 2027,
  url,
  enabled: true,
  refreshPolicy: "daily",
  strategies: ["official_markup"],
};
const html = `<!doctype html><head><link rel="canonical" href="${url}"></head>
<main id="main"><article id="post-9784"><h1 class="entry-title">
KREATOR KOMPLETTIEREN DAS HEADLINER-TRIO BEIM RELOAD 2027</h1>
<div class="entry-content single-page">
<p>Mit KREATOR steht der dritte Headliner für unser RELOAD 2027 fest.
Neben KREATOR sind es ELECTRIC CALLBOY und HEAVEN SHALL BURN.
Vom 12. bis 14. August 2027 verbindet das Line-up deutsche Headliner mit einem internationalen Programm.</p>
<p>Reload Festival 2027 – 12. – 14. August – WELCOME HOME!</p>
<p>Mit: Electric Callboy, Heaven Shall Burn, Kreator, A &amp; B, C feat. D, E und F</p>
</div></article><aside><p>Mit: related post</p></aside></main>`;
const extract = (input = html, bound = source) =>
  extractFestivalCandidate(input, bound, "2026-12-01T22:00:00Z");
const current = {
  slug: source.festivalSlug,
  editionYear: 2027,
  city: "Sulingen",
  status: "tba",
  headliners: [],
  lineup: ["Previously reviewed"],
};

test("Reload binds the announcement, date range and explicitly billed names, retaining compound acts", () => {
  const c = extract();
  assert.deepEqual(c.headliners, ["Kreator", "Electric Callboy", "Heaven Shall Burn"]);
  assert.deepEqual(c.lineup, ["A & B", "C feat. D", "E", "F"]);
  assert.deepEqual([c.startDate, c.endDate], ["2027-08-12", "2027-08-14"]);
  assert.equal(c.status, "partial");
  assert.equal(c.artistListMode, "additive");
  assert.equal(c.lineupScope, "announcement");
  assert.equal(c.ticketStatus, undefined);
  assert.ok(c.evidence.every(({ sourceUrl }) => sourceUrl === url));
  const result = evaluateCandidate(current, c);
  assert.equal(result.publishable, false);
  assert.ok(result.reviewReasons.includes(RELOAD_REVIEW));
  assert.ok(!result.changes.some(({ kind }) => kind.endsWith("_removed")));
  const replay = evaluateCandidate(
    { ...current, ...c, lineup: [...current.lineup, ...c.lineup] },
    c,
  );
  assert.equal(replay.publishable, false);
  assert.deepEqual(replay.changes, []);
  assert.deepEqual(replay.reviewReasons, []);
});

test("Reload fails closed on wrong year/identity, missing bill, duplicate billing and contradictory dates", () => {
  for (const [body, bound] of [
    [html, { ...source, editionYear: 2028 }],
    [html, { ...source, url: "https://example.test/2027" }],
    [html.replace('id="post-9784"', 'id="post-123"'), source],
    [html.replace("Mit:", "Archiv:"), source],
    [html.replace("E und F", "E und Kreator"), source],
    [html.replace("14. August – WELCOME", "15. August – WELCOME"), source],
    [html.replace("</article>", ""), source],
  ]) {
    const c = extract(body, bound);
    assert.deepEqual(c.evidence, []);
    assert.ok(c.warnings.length);
  }
});

test("Reload fetch refuses redirects and source overrides before performing an unrelated request", async () => {
  const result = await fetchSource(source, {
    fetchImpl: async (target, options) => {
      assert.equal(target, url);
      assert.equal(options.redirect, "error");
      return new Response(html);
    },
  });
  assert.equal(result.response.status, 200);
  await assert.rejects(
    fetchSource(
      { ...source, fetchUrl: "https://example.test/2027" },
      {
        fetchImpl: async () => assert.fail("Unexpected fetch"),
      },
    ),
    /Unverified Reload announcement source/,
  );
});

test("Reload replay recognizes the published straight-apostrophe artist without hiding a new artist", () => {
  const stated = "Humanity’s Last Breath";
  const canonical = "Humanity's Last Breath";
  const artists = [{ id: "1", slug: "humanitys-last-breath", name: canonical, aliases: [] }];
  const article = html.replace("E und F", `E und ${stated}`);
  const candidate = extract(article);
  const published = {
    ...current,
    ...candidate,
    lineup: [...candidate.lineup.slice(0, -1), canonical],
  };
  assert.equal(candidate.lineup.at(-1), stated);
  const replay = evaluateCandidate(published, candidate, artists);
  assert.deepEqual(replay.changes, []);
  assert.deepEqual(replay.reviewReasons, []);

  const changed = extract(article.replace(` und ${stated}`, `, ${stated} und New Fixture Act`));
  const later = evaluateCandidate(published, changed, artists);
  assert.deepEqual(
    later.changes.map(({ kind, after }) => [kind, after]),
    [["artist_added", "New Fixture Act"]],
  );
  assert.equal(later.publishable, false);
  assert.ok(later.reviewReasons.includes(RELOAD_REVIEW));

  const ambiguous = evaluateCandidate(published, candidate, [
    ...artists,
    { id: "2", slug: "other-artist", name: "Other Artist", aliases: [stated] },
  ]);
  assert.equal(ambiguous.publishable, false);
  assert.ok(ambiguous.reviewReasons.includes(`Ambiguous artist alias: ${stated}`));

  const duplicate = extract(article.replace(`E und ${stated}`, `${canonical} und ${stated}`));
  const collision = evaluateCandidate(published, duplicate, artists);
  assert.equal(collision.publishable, false);
  assert.ok(collision.reviewReasons.includes("Duplicate artist alias identities require review"));
});

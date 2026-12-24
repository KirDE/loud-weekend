import assert from "node:assert/strict";
import test from "node:test";
import { reconcileSealedRecipeReview } from "../lib/ingestion/recipes/review-observations.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { diagnoseRecipeReplay, readProgramEntryWitness } from "../lib/ingestion/recipes/replay.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const origin = "https://event.example";
const url = origin + "/lineup/";
const binding = {
  version: 1,
  bindingId: "scoped-links",
  revision: 1,
  origin,
  entryPath: "/lineup/",
  documentPaths: ["/lineup/"],
  editionYear: 2027,
};
const recipe = {
  version: 1,
  recipeId: "scoped-links",
  revision: 1,
  steps: [
    {
      id: "entry",
      access: { kind: "entry" },
      format: "html",
      section: ".current",
      edition: { kind: "html", selector: "h2", yearAffixes: { before: "Lineup ", after: "" } },
      lineupLinkInterval: {
        dateSelector: ".date-banner",
        dateLabel: {
          daySeparator: ". & ",
          monthPrefix: ". ",
          monthName: "August",
          monthNumber: 8,
          afterYear: " at the venue",
        },
        linkContainer: ".artists",
        artistPathPrefix: "/acts/",
        continuationSelector: ".continuation",
        continuationText: "More to come!",
      },
      fields: { lineup: { kind: "html", selector: "a" } },
    },
  ],
};
const html =
  `<head><link rel="canonical" href="${url}"></head>` +
  '<p class="date-banner">07. &amp; 08. August 2027 at the venue</p>' +
  '<section class="current"><div><h2>Lineup 2027</h2></div><div class="artists">' +
  '<a href="/acts/first/"><span>First Band</span></a>' +
  '<a href="/acts/second/">Second Band</a>' +
  '<a href="/acts/hidden/" hidden>Hidden Band</a>' +
  '<!-- <a href="/acts/comment/">Comment Band</a> -->' +
  '</div><p class="continuation">More to come!</p></section>' +
  '<section><div class="artists"><a href="/acts/old/">Old Band</a></div></section>';
const captures = (body) => [{ body, url, format: "html", observedAt: "2026-12-09T15:15:00.000Z" }];

test("scoped additive links record exact membership, date and continuation evidence", () => {
  const preview = diagnoseRecipeReplay(binding, recipe, captures(html));
  assert.equal(preview.requiredCollectionComplete, true);
  const { lineup } = preview.observations;
  assert.deepEqual(lineup.value, ["First Band", "Second Band"]);
  assert.deepEqual(lineup.interval, {
    startDate: "2027-08-07",
    endDate: "2027-08-08",
    cardCount: 2,
    selector: ".date-banner",
  });
  assert.deepEqual(lineup.scopedLinks.continuation, {
    selector: ".continuation",
    text: "More to come!",
  });
  assert.equal(lineup.scopedLinks.items[1].url, origin + "/acts/second/");
  const result = reconcileSealedRecipeReview({
    captureId: "fixture",
    attempt: { sourceId: "source", editionId: "edition" },
    preview,
  });
  assert.equal(result.batch.observations[0].evidence.section, ".current");
  assert.equal(result.batch.observations[0].evidence.valueLocation, 'html:a[href="/acts/first/"]');
});

test("linked predecessor comparison preserves exact ordered links and interval across the program budget", () => {
  const prior = diagnoseRecipeReplay(binding, recipe, captures(html)).observations.lineup;
  const read = (inputs) =>
    readProgramEntryWitness(binding, recipe, inputs, { kind: "links" }).observations.lineup;
  const body = html.padEnd(10_485_760);
  assert.deepEqual(read(captures(body)), {
    ...prior,
    evidence: { ...prior.evidence, documentSha256: sha256Text(body) },
  });
  assert.throws(() => diagnoseRecipeReplay(binding, recipe, captures(body)), /Invalid captured/);
  assert.throws(() => read(captures(body + " ")), /Invalid captured/);
  assert.throws(() => read([...captures(html), ...captures(html)]), /Invalid captured/);
  assert.throws(() => read([{ ...captures(body)[0], url: origin + "/" }]), /Invalid captured/);
  assert.throws(() => read(captures(body.replace("Lineup 2027", "Lineup 2026"))));
  assert.throws(
    () => readProgramEntryWitness(binding, recipe, captures(body), { kind: "cards" }),
    /Invalid program/,
  );
});

test("linked billing preserves rendered boundaries and keeps split inline words together", () => {
  const cases = [
    ["First<br>Band", "First Band"],
    ["<div>First</div><div>Band</div>", "First Band"],
    ["Fi<em>rst</em> Band", "First Band"],
    ["Fi<br hidden>rst Band", "First Band"],
  ];
  for (const [markup, expected] of cases) {
    const body = html.replace("<span>First Band</span>", markup);
    const preview = diagnoseRecipeReplay(binding, recipe, captures(body));
    assert.deepEqual(preview.observations.lineup?.value, [expected, "Second Band"], markup);
  }
});

test("a section that also matches the link container does not admit the links beside that container", () => {
  const body = html
    .replace('class="current"', 'class="current artists"')
    .replace('<p class="continuation">', '<p><a href="/acts/old/">Old Band</a></p>$&');
  const read = (page) =>
    diagnoseRecipeReplay(binding, recipe, captures(page)).observations.lineup?.value;
  assert.deepEqual(read(body), ["First Band", "Second Band"]);
  // Containers inside each other and template content add nothing.
  const inner = '<div class="artists"><a href="/acts/second/">Second Band</a></div>';
  const template = '<template><a href="/acts/template/">Template Band</a></template>';
  assert.deepEqual(
    read(body.replace('<a href="/acts/second/">Second Band</a>', inner + template)),
    ["First Band", "Second Band"],
  );
});

test("links below many containers inside each other are looked up once", () => {
  const nested = '<div class="artists">'.repeat(480) + '<a href="/news/">News</a>'.repeat(6000);
  const body = html.replace("</section>", nested + "</section>");
  const { lineup } = withinCpuBudget(() =>
    diagnoseRecipeReplay(binding, recipe, captures(body)),
  ).observations;
  assert.deepEqual(lineup?.value, ["First Band", "Second Band"]);
});

test("incomplete, contradictory or unauthorized evidence does not produce a lineup observation", () => {
  const copies = [
    html.replace('class="continuation"', 'class="continuation" hidden'),
    html.replace('class="continuation"', 'class="unrelated"'),
    html.replace("More to come!", "Complete lineup"),
    html.replace("Lineup 2027", "<span hidden>Lineup 2027</span>"),
    html.replace("Lineup 2027", "Lineup 2026"),
    html.replace("August 2027", "August 2026"),
    html.replace("08. August", "18. August"),
    html.replace('class="date-banner"', 'class="date-banner" aria-hidden="true"'),
    html.replace('href="/acts/second/"', 'href="/acts/first/"'),
    html.replace('href="/acts/second/"', 'href="//other.example/acts/second/"'),
    html.replace('href="/acts/second/"', 'href="/acts/second/" aria-labelledby="old"'),
    html.replace("</head>", '<base href="https://other.example/"></head>'),
    html.replace(`rel="canonical" href="${url}"`, 'rel="canonical" href="https://other.example/"'),
  ];
  for (const [index, body] of copies.entries()) {
    assert.notEqual(body, html, String(index));
    const result = diagnoseRecipeReplay(binding, recipe, captures(body));
    assert.equal(result.requiredCollectionComplete, false, String(index));
    assert.equal(result.observations.lineup, undefined, String(index));
  }
});

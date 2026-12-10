import assert from "node:assert/strict";
import test from "node:test";
import { compareSealedProgramEntry } from "../lib/ingestion/recipe-program/offline-program-entry.ts";
import { RECIPE_PROGRAM_ENGINE, runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { programCaptureInput } from "../lib/ingestion/recipes/program-captures.ts";
import { prepareProgramCaptureSet } from "../lib/ingestion/recipes/sealed-replay.ts";

const sourceUrl = "https://festival.example.test/";
const physicalUrl = sourceUrl + "en/";
const ticketsUrl = physicalUrl + "tickets/";
const observedAt = "2026-12-09T08:18:05.331Z";
const now = "2026-12-09T08:20:00.000Z";
const expiresAt = "2026-12-10T08:18:05.331Z";
const first = '<time datetime="2027-08-18">18/08/2027</time>';
const last = '<time datetime="2027-08-21">21/08/2027</time>';
const dates = first + " – " + last;
const navigation = `<a href="${ticketsUrl}">Festival tickets</a>`;
const body = [
  `<head><link rel="canonical" href="${physicalUrl}"><meta property="og:url" content="${physicalUrl}"></head>`,
  '<header><div class="date-header"><p class="days">' + dates + "</p></div>",
  '<nav><ul><li id="information">' + navigation + "</li></ul></nav></header>",
  '<main><h1 class="page-title">Example Festival ' + dates + "</h1></main>",
].join("");
const authority = {
  sourceUrl,
  festivalSlug: "example-festival",
  editionYear: 2027,
  datePair: {
    primary: ".date-header > .days",
    corroborating: ".page-title",
    editorialScope: "main",
    headingPrefix: "Example Festival",
    format: "dayMonthYearSlash",
  },
  navigation: { scopeMarker: "#information", link: "a", text: "Festival tickets", url: ticketsUrl },
};
const binding = {
  version: 1,
  bindingId: "entry-pair",
  revision: 1,
  editionYear: 2027,
  origin: "https://festival.example.test",
  entryPath: "/",
  entryFetchPath: "/en/",
  documentPaths: ["/"],
};

function fixtureCandidate(facts) {
  return {
    schemaVersion: 1,
    sourceUrl,
    festivalSlug: authority.festivalSlug,
    fetchedAt: observedAt,
    observedEditionYears: [2027],
    warnings: [],
    evidence: Object.keys(facts).map((field) => ({ field, sourceUrl, observedAt })),
    ...facts,
  };
}

const candidate = fixtureCandidate({
  startDate: "2027-08-18",
  endDate: "2027-08-21",
  status: "partial",
  ticketStatus: "sold_out",
  ticketsUrl,
});

async function capture(html = body, parsed = candidate) {
  const recipe = {
    version: 2,
    recipeId: binding.bindingId,
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: `function parse() { return ${JSON.stringify({ candidate: parsed })}; }`,
  };
  const bodies = [{ url: sourceUrl, format: "html", body: html, observedAt }];
  const acquisition = [
    {
      requestedUrl: physicalUrl,
      finalUrl: physicalUrl,
      redirects: [],
      status: 200,
      contentType: "text/html",
    },
  ];
  const executed = await runRecipeProgram(recipe.source, programCaptureInput(binding, bodies));
  assert.equal(executed.status, "parsed");
  const result = JSON.stringify(executed);
  const sealed = prepareProgramCaptureSet(binding, recipe, bodies, expiresAt, acquisition, {
    payload: result,
    outcome: { status: "candidate", diagnostic: false },
  });
  return { binding, recipe, bodies, now, result, sha256: sealed.sha256, manifest: sealed.manifest };
}

const compare = async (html, parsed, approved = authority) =>
  compareSealedProgramEntry(await capture(html, parsed), approved);

test("paired dates preserve logical provenance without promoting unverified facts", async () => {
  const actual = await compare();
  assert.equal(actual.status, "compared");
  assert.deepEqual(actual.candidate, candidate);
  assert.equal(actual.physicalUrl, physicalUrl);
  assert.deepEqual(actual.unprovenFields, ["status", "ticketStatus"]);
  assert.deepEqual(
    actual.verifiedEvidence,
    [
      ["startDate", "18/08/2027"],
      ["endDate", "21/08/2027"],
      ["ticketsUrl", "Festival tickets | " + ticketsUrl],
    ].map(([field, excerpt]) => ({
      field,
      excerpt,
      sourceUrl,
      observedAt,
      contentHash: sha256Text(body),
      adapter: "recipe-program",
    })),
  );
  const datesOnly = fixtureCandidate({
    startDate: candidate.startDate,
    endDate: candidate.endDate,
  });
  const sparse = await compare(body, datesOnly);
  assert.equal(sparse.status, "compared");
  assert.deepEqual(sparse.candidate, datesOnly);
  assert.deepEqual(
    sparse.verifiedEvidence.map(({ field }) => field),
    ["startDate", "endDate"],
  );
  assert.deepEqual(sparse.unprovenFields, []);
});

test("approved physical route is separately sealed and cannot be substituted by the guest or metadata", async () => {
  const sealed = await capture();
  for (const input of [
    { ...sealed, now: expiresAt },
    { ...sealed, result: sealed.result.replace("sold_out", "available") },
    { ...sealed, bodies: [{ ...sealed.bodies[0], url: physicalUrl }] },
    { ...sealed, binding: { ...binding, entryFetchPath: "/different/" } },
  ])
    assert.equal((await compareSealedProgramEntry(input, authority)).status, "blocked");
  const swapped = structuredClone(sealed);
  swapped.manifest.documents[0].acquisition.requestedUrl = sourceUrl;
  swapped.manifest.documents[0].acquisition.finalUrl = sourceUrl;
  swapped.sha256 = sha256Text(JSON.stringify(swapped.manifest));
  assert.equal((await compareSealedProgramEntry(swapped, authority)).status, "blocked");
  for (const html of [
    body.replace(`rel="canonical" href="${physicalUrl}`, `rel="canonical" href="${sourceUrl}`),
    body.replace(
      `property="og:url" content="${physicalUrl}`,
      'property="og:url" content="https://outside.test/',
    ),
    body.replace("</head>", `<link rel="canonical" href="${physicalUrl}"></head>`),
    body.replace("</head>", '<base href="https://outside.test/"></head>'),
  ])
    assert.equal((await compare(html)).status, "blocked");
});

test("conflicting, stale, hidden or incomplete date witnesses cannot project a candidate", async () => {
  for (const label of [
    dates.replace(last, last.replaceAll("21", "22")),
    dates.replace(last, last.replace("21/08", "22/08")),
    dates.replaceAll("2027", "2026"),
    dates.replace("<time", "<time hidden"),
    dates.replace("<time", '<time aria-label="22/08/2027"'),
    dates + last,
    last + " – " + first,
  ]) {
    const changed = body.replace("Example Festival " + dates, "Example Festival " + label);
    assert.equal((await compare(changed)).status, "blocked");
  }
  const reused = {
    ...authority,
    datePair: { ...authority.datePair, corroborating: authority.datePair.primary },
  };
  assert.equal((await compare(body, candidate, reused)).status, "blocked");
  const inventedMember = { ...candidate, lineup: ["Fabricated fixture artist"] };
  assert.equal((await compare(body, inventedMember)).reason, "programCandidateOutOfScope");
});

test("unusable navigation leaves both date witnesses and raw ticket observations independently intact", async () => {
  for (const changed of [
    body.replace(navigation, ""),
    body.replace('id="information"', 'id="information" data-edition-year="2026"'),
    body.replace(navigation, navigation.replace("<a ", '<a aria-label="Archived 2026" ')),
    body.replace(navigation, navigation + navigation),
    body.replace(navigation, navigation.replace("<a ", '<a aria-disabled="true" ')),
    body.replace(navigation, navigation.replace(ticketsUrl, "https://outside.test/tickets/")),
  ]) {
    const actual = await compare(changed);
    assert.equal(actual.status, "compared");
    assert.deepEqual(actual.candidate, candidate);
    assert.deepEqual(actual.unprovenFields, ["status", "ticketStatus", "ticketsUrl"]);
    assert.deepEqual(
      actual.verifiedEvidence.map(({ field }) => field),
      ["startDate", "endDate"],
    );
  }
});

test("closed disclosure cannot prove dates and one reviewable current headline can veto them", async () => {
  const title = '<h1 class="page-title">Example Festival ' + dates + "</h1>";
  const nextDates = dates.replaceAll("18", "19").replaceAll("21", "22");
  const conflicting = "<h2>Example Festival " + nextDates + "</h2>";
  const nested = (attributes = "") =>
    `<h2>Example Festival <span${attributes}>${nextDates}</span></h2>`;
  const plain = (range, attributes = "") =>
    `<h2>Example Festival <span${attributes}>${range}</span></h2>`;
  const currentConflict = "19/08/2027 – 22/08/2027";
  for (const [markup, expected] of [
    ["<details>" + title + "</details>", "blocked"],
    ["<details open>" + title + "</details>", "compared"],
    ["<dialog>" + title + "</dialog>", "blocked"],
    ["<dialog open>" + title + "</dialog>", "compared"],
    [title + conflicting, "blocked"],
    [title + nested(), "blocked"],
    [title + nested(" hidden"), "compared"],
    [title + nested(' data-edition-year="2026"'), "compared"],
    [title.replace(dates, "<span>" + dates + "</span>"), "blocked"],
    [title + "<details>" + conflicting + "</details>", "compared"],
    [title + conflicting.replace("<h2>", '<h2 data-edition-year="2026">'), "compared"],
    [title + conflicting.replace("Example Festival", "Another festival"), "compared"],
    [title + "<h2>Example Festival " + dates + "</h2>", "compared"],
    [title + plain(currentConflict), "blocked"],
    [title + plain("18/08/2027 – 21/08/2027"), "compared"],
    [title + plain(currentConflict, " hidden"), "compared"],
    [title + plain(currentConflict, ' data-edition-year="2026"'), "compared"],
    [title + plain("19/08/2026 – 22/08/2026"), "compared"],
  ]) {
    const changed = body.replace(title, markup);
    assert.equal((await compare(changed)).status, expected, markup);
  }
});

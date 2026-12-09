import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import {
  replaySingleDocumentMigrationCase,
  reportSingleDocumentMigrationCase,
} from "../lib/ingestion/recipe-migration-case.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { diagnoseRecipeReplay, replayRecipe } from "../lib/ingestion/recipes/replay.ts";

const html = readFileSync(
  new URL("./fixtures/official-markup/summer-punch-full.html", import.meta.url),
  "utf8",
);
const origin = "https://summerpunchfestival.pl";
const date = "2026-11-20T15:59:00.000Z";
const binding = {
  version: 1,
  bindingId: "linked-lineup-fixture",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
};
const source = {
  festivalSlug: "summer-punch",
  url: origin + "/",
  editionYear: 2027,
  strategies: ["official_markup"],
  enabled: true,
  refreshPolicy: "daily",
};
const recipe = {
  version: 1,
  recipeId: "linked-lineup-fixture",
  revision: 1,
  steps: [
    {
      id: "home",
      access: { kind: "entry" },
      format: "html",
      edition: {
        kind: "html",
        selector: "head > title",
        yearAffixes: { before: "Summer Punch Festival ", after: " w Warszawie | Bilety, daty" },
      },
      linkedLineup: {
        scope: ".hero-shell__section",
        headingSelector: ".relative > h1",
        calendarSelector: "p",
        headingBeforeDates: "Summer Punch Festival, ",
        headingAfterDates: ", Letnia Scena Progresji, Warszawa. Wystąpią: ",
        month: { name: "czerwca", number: 6 },
        artistPathPrefix: "/lineup/",
        ticketsPath: "/bilety",
      },
      fields: { lineup: { kind: "html", selector: "a" } },
    },
  ],
};

function captures(body) {
  return [{ format: "html", body, url: origin + "/", observedAt: date }];
}

test("sealed-source shape agrees with the legacy dates, lineup order and canonical ticket link", () => {
  const prior = extractFestivalCandidate(html, source, date);
  const { lineup } = replayRecipe(binding, recipe, captures(html)).observations;
  assert.deepEqual(lineup.value, prior.lineup);
  assert.equal(lineup.linkedAnnouncement.assertion, prior.artistListMode);
  assert.equal(lineup.linkedAnnouncement.startDate, prior.startDate);
  assert.equal(lineup.linkedAnnouncement.endDate, prior.endDate);
  assert.equal(lineup.linkedAnnouncement.ticketsUrl, prior.ticketsUrl);
  assert.equal(lineup.linkedAnnouncement.items[0].accessibleLabel, "mgk, THU 17.06");
  assert.equal(lineup.linkedAnnouncement.items[1].accessibleLabel, "Architects, FRI 18.06");
  assert.equal(lineup.linkedAnnouncement.items[0].url, origin + "/lineup/mgk");
  assert.equal(lineup.linkedAnnouncement.items[2].accessibleLabel, null);
  assert.throws(() => validateRecipeDraft(binding, recipe), /offline parity only/);
});

function migrationInput() {
  const prior = extractFestivalCandidate(html, source, date);
  return {
    sourceId: "summer-punch-fixture-source",
    editionId: "summer-punch-fixture-edition",
    baseline: {
      slug: source.festivalSlug,
      editionYear: source.editionYear,
      city: prior.city,
      startDate: prior.startDate,
      endDate: prior.endDate,
      status: "partial",
      ticketStatus: "unknown",
      ticketsUrl: prior.ticketsUrl,
      headliners: [prior.lineup[0]],
      lineup: [...prior.lineup.slice(1), "Previously Announced Artist"],
    },
    artists: [],
    source,
    binding,
    recipe,
    captures: captures(html),
    expiresAt: "2026-11-22T00:00:00.000Z",
    replayAt: "2026-11-21T00:00:00.000Z",
  };
}

test("same sealed bytes compare the linked fields while application and side effects remain blocked", () => {
  const report = reportSingleDocumentMigrationCase(migrationInput(), {
    legacy: "a".repeat(40),
    recipe: "b".repeat(40),
  });
  assert.deepEqual(report.observedFields.recipe, ["endDate", "lineup", "startDate", "ticketsUrl"]);
  assert.equal(report.recipeLineupDecision, "notEvaluated");
  assert.equal(report.migrationStatus, "blocked");
  assert.ok(report.evidenceGaps.includes("downstreamProposalNotEvaluated"));
  const { preview } = replaySingleDocumentMigrationCase(migrationInput()).recipe;
  const evidence = preview.batch.observations[0].evidence;
  assert.equal(evidence.section, ".hero-shell__section");
  assert.equal(evidence.valueLocation, 'html:a[href="/lineup/mgk"]');
  const absolute = html.replace('href="/lineup/mgk"', `href="${origin}/lineup/mgk"`);
  const result = replaySingleDocumentMigrationCase({
    ...migrationInput(),
    captures: captures(absolute),
  });
  assert.equal(
    result.recipe.preview.batch.observations[0].evidence.valueLocation,
    `html:a[href="${origin}/lineup/mgk"]`,
  );
});

test("the sealed comparison requires the exact direct registered source", () => {
  const foreign = "https://foreign.example";
  const indirect = migrationInput();
  indirect.source = { ...source, fetchUrl: foreign + "/" };
  indirect.binding = { ...binding, origin: foreign };
  indirect.captures = captures(html.replaceAll(origin, foreign)).map((capture) => ({
    ...capture,
    url: foreign + "/",
  }));
  const cases = [
    indirect,
    { ...migrationInput(), source: { ...source, fetchUrl: source.url } },
    { ...migrationInput(), source: { ...source, followLinkPattern: "/lineup/" } },
    { ...migrationInput(), source: { ...source, headers: { "accept-language": "pl" } } },
  ];
  for (const input of cases) {
    assert.throws(
      () =>
        reportSingleDocumentMigrationCase(input, {
          legacy: "a".repeat(40),
          recipe: "b".repeat(40),
        }),
      /exact direct registered source/,
    );
  }
});

test("ambiguous dates, title, source, hidden links and incomplete lineups withhold the evidence", () => {
  const cases = [
    html.replace("Festival, 17-19 czerwca", "Festival, 17-20 czerwca"),
    html.replace("THU 17.06", "SAT 17.06"),
    html.replace("THU 17.06", "THU 17.07"),
    html.replace("</body>", "<p>10-12.06.2026</p></body>"),
    html.replace('href="/lineup/mgk"', 'href="//other.example/lineup/mgk"'),
    html.replace('href="/lineup/mgk"', 'href="/lineup/mgk?year=2026"'),
    html.replace('href="/lineup/mgk"', `href="/lineup/${"x".repeat(500)}"`),
    html.replace('href="/lineup/mgk"', 'href="/archive/mgk"'),
    html.replace('href="/lineup/mgk"', 'hidden href="/lineup/mgk"'),
    html.replace('href="/lineup/mgk"', 'aria-labelledby="other-act" href="/lineup/mgk"'),
    html.replace(">Currents</a>", '><span aria-hidden="true">Currents</span></a>'),
    html.replace('href="/lineup/currents"', 'href="/lineup/beartooth"'),
    html.replace("Wystąpią: mgk,", "Wystąpią: Other Artist,"),
    html.replaceAll('href="/bilety"', 'href="/other-tickets"'),
    html.replace("</head>", '<base href="https://other.example/"></head>'),
    html.replace(
      "Summer Punch Festival 2027 w Warszawie",
      "Summer Punch Festival 2026 w Warszawie",
    ),
  ];
  for (const [index, body] of cases.entries()) {
    const result = diagnoseRecipeReplay(binding, recipe, captures(body));
    assert.notEqual(body, html, "fixture mutation " + index);
    assert.equal(result.requiredCollectionComplete, false, "fixture mutation " + index);
    assert.equal(result.observations.lineup, undefined);
  }
});

test("artwork and hidden decorations do not replace the visible or accessible link names", () => {
  const decorated = html.replace(
    ">Currents</a>",
    '>Currents<span aria-hidden="true">decorative</span></a>',
  );
  const { lineup } = replayRecipe(binding, recipe, captures(decorated)).observations;
  assert.equal(lineup.value[5], "Currents");
});

test("a new ordered artist requires corroboration in the current announcement and can be replayed", () => {
  const body = html
    .replace("Wystąpią: mgk,", "Wystąpią: New Artist, mgk,")
    .replace(
      '<div class="hero-lineup-stage',
      '<a href="/lineup/new-artist">New Artist</a><div class="hero-lineup-stage',
    );
  const { lineup } = replayRecipe(binding, recipe, captures(body)).observations;
  assert.equal(lineup.value.length, 17);
  assert.equal(lineup.value[0], "New Artist");
});

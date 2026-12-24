import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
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

test("sealed-source shape proves the dates, lineup order and canonical ticket link", () => {
  const { lineup } = replayRecipe(binding, recipe, captures(html)).observations;
  assert.deepEqual(lineup.value.slice(0, 3), ["mgk", "Architects", "3OH!3"]);
  assert.equal(lineup.value.length, 16);
  assert.equal(lineup.linkedAnnouncement.assertion, "additive");
  assert.equal(lineup.linkedAnnouncement.startDate, "2027-06-17");
  assert.equal(lineup.linkedAnnouncement.endDate, "2027-06-19");
  assert.equal(lineup.linkedAnnouncement.ticketsUrl, origin + "/bilety");
  assert.equal(lineup.linkedAnnouncement.items[0].accessibleLabel, "mgk, THU 17.06");
  assert.equal(lineup.linkedAnnouncement.items[1].accessibleLabel, "Architects, FRI 18.06");
  assert.equal(lineup.linkedAnnouncement.items[0].url, origin + "/lineup/mgk");
  assert.equal(lineup.linkedAnnouncement.items[2].accessibleLabel, null);
  assert.throws(() => validateRecipeDraft(binding, recipe), /offline parity only/);
});

test("a calendar selector may also match the ordinary wrappers around the page", () => {
  const broad = structuredClone(recipe);
  broad.steps[0].linkedLineup.calendarSelector = "div";
  const dated = html.replace(/<p([^>]*)>(17[-–]19\.06\.2027)<\/p>/, "<div$1>$2</div>");
  assert.notEqual(dated, html);
  const body = dated.replace(/<body[^>]*>/, (tag) => tag + "<div>".repeat(20));
  const { lineup } = replayRecipe(binding, broad, captures(body)).observations;
  assert.equal(lineup.value.length, 16);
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

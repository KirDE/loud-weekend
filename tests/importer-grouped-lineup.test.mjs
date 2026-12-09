import assert from "node:assert/strict";
import { test } from "node:test";
import { reportSingleDocumentMigrationCase } from "../lib/ingestion/recipe-migration-case.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { compareGroupedLineup } from "../lib/ingestion/recipes/grouped-lineup-comparison.ts";
import { diagnoseRecipeReplay } from "../lib/ingestion/recipes/replay.ts";
import { validateRecipePair } from "../lib/ingestion/recipes/schema.ts";
import {
  prepareRecipeCaptureSet,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example.test";
const url = origin + "/edition";
const observedAt = "2026-12-09T09:00:00.000Z";
const replayAt = "2026-12-09T10:00:00.000Z";
const expiresAt = "2026-12-10T09:00:00.000Z";
const dates = { startDate: "2027-06-04", endDate: "2027-06-06" };
const binding = {
  version: 1,
  bindingId: "grouped-fixture",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/edition",
  documentPaths: ["/edition"],
};
const recipe = {
  version: 1,
  recipeId: "grouped-fixture",
  revision: 1,
  steps: [
    {
      id: "entry",
      access: { kind: "entry" },
      format: "html",
      section: ".days",
      edition: { kind: "html", selector: "head > title" },
      fields: {},
      groupedLineup: {
        date: {
          order: "dayFirst",
          before: "Fixture | ",
          after: " | Venue",
          month: { name: "Juni", number: 6 },
          daySeparator: " - ",
        },
        daySelector: ".day",
        dayHeadingSelector: "h3",
        weekdays: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
        anchorSelector: ".act",
        labelSelector: "span",
        artistPathPrefix: "/artists/",
        logo: { selector: ".logo", altPrefix: "Logo " },
        billingLabels: { headliners: ["Top"], lineup: ["Artists", "Guests"] },
      },
    },
  ],
};

const header = `<head><title>Fixture | 4 - 6 Juni 2027 | Venue</title><link rel="canonical" href="${url}"></head>`;
function act(path, label, logo = false) {
  const content = logo
    ? `<img class="logo" src="/fixture.svg" title="${label}" alt="Logo ${label}">`
    : `<span>${label}</span>`;
  return `<a class="act" href="/artists/${path}">${content}</a>`;
}
const featured = act("featured", "Feature Billing", true);
const opening = act("opening", "Opening Act");
const ordinary = act("ordinary", "Ordinary Act");
const guest = act("guest", "Guest Act");
const html = `${header}<main class="days">
  <section class="day"><h3>Freitag, 4. Juni</h3>
    <div aria-label="Top">${featured}</div><div aria-label="Artists">${opening}</div></section>
  <section class="day"><h3>Samstag, 5. Juni</h3>
    <div aria-label="Top">${act("second", "Second Act")}</div><div aria-label="Artists">${ordinary}</div></section>
  <section class="day"><h3>Sonntag, 6. Juni</h3>
    <div aria-label="Guests">${guest}</div></section>
  </main>`;
const capture = (body) => ({ url, format: "html", observedAt, body });
const diagnose = (body, spec = recipe) => diagnoseRecipeReplay(binding, spec, [capture(body)]);

const artists = ["Featured Artist", "Second Act", "Opening Act", "Ordinary Act", "Guest Act"].map(
  (name, i) => ({
    id: `artist-${i}`,
    slug: `act-${i}`,
    name,
    aliases: i === 0 ? ["Feature Billing"] : [],
    identityState: i === 0 ? "UNRESOLVED" : "LINKED",
  }),
);
const canonical = [1, 0, 4, 3, 2].map((i, position) => ({
  artistId: artists[i].id,
  artist: { name: artists[i].name, aliases: artists[i].aliases },
  status: "ANNOUNCED",
  billing: i <= 1 ? "HEADLINER" : "LINEUP",
  position,
}));
const compare = (preview, roster = canonical, aliases = artists) =>
  compareGroupedLineup(preview, dates, roster, aliases);

test("sealed localized days retain explicit billing, logo witnesses and unchanged canonical IDs", () => {
  const input = capture(html);
  const receipt = {
    requestedUrl: url,
    finalUrl: url,
    redirects: [],
    status: 200,
    contentType: "text/html",
  };
  const seal = prepareRecipeCaptureSet(binding, recipe, [input], expiresAt, [receipt]);
  const replay = replaySealedRecipe(binding, recipe, seal.sha256, seal.manifest, [input], replayAt);
  assert.equal(replay.status, "replayed");
  assert.equal(replay.preview.requiredCollectionComplete, true);
  const { headliners, lineup } = replay.preview.observations;
  assert.deepEqual(headliners.groupedLineup, {
    days: ["2027-06-04", "2027-06-05", "2027-06-06"],
    items: [
      {
        value: "Feature Billing",
        href: "/artists/featured",
        day: "2027-06-04",
        roleLabel: "Top",
        labelProof: "logo",
      },
      {
        value: "Second Act",
        href: "/artists/second",
        day: "2027-06-05",
        roleLabel: "Top",
        labelProof: "text",
      },
    ],
  });
  assert.equal(lineup.groupedLineup.items[2].roleLabel, "Guests");
  assert.deepEqual(lineup.interval, { ...dates, cardCount: 3, selector: "head > title" });
  assert.equal(lineup.evidence.documentSha256, seal.manifest.documents[0].sha256);
  const prior = structuredClone({ canonical, artists });
  assert.deepEqual(compare(replay.preview), {
    status: "noChanges",
    observed: {
      headliners: ["artist-0", "artist-1"],
      lineup: ["artist-2", "artist-3", "artist-4"],
    },
    canonical: {
      headliners: ["artist-1", "artist-0"],
      lineup: ["artist-4", "artist-3", "artist-2"],
    },
  });
  assert.deepEqual({ canonical, artists }, prior);
  const matchingLogoAria = html.replace(
    'class="logo"',
    'class="logo" aria-label="Feature Billing"',
  );
  assert.equal(compare(diagnose(matchingLogoAria)).status, "noChanges");
  assert.throws(() => validateRecipeDraft(binding, recipe), /Grouped lineup.*offline parity only/);
});

test("closed edition proof accepts either declared locale grammar and rejects incorrect title or origin", () => {
  const spec = structuredClone(recipe);
  const grouped = spec.steps[0].groupedLineup;
  grouped.date.order = "monthFirst";
  grouped.date.month.name = "June";
  grouped.date.daySeparator = "–";
  grouped.weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const localized = html
    .replace("4 - 6 Juni 2027", "June 4–6, 2027")
    .replace("Freitag, 4. Juni", "Friday, June 4")
    .replace("Samstag, 5. Juni", "Saturday, June 5")
    .replace("Sonntag, 6. Juni", "Sunday, June 6");
  assert.equal(compare(diagnose(localized, spec)).status, "noChanges");
  for (const body of [
    html.replace("Juni 2027", "Juni 2026"),
    html.replace("4 - 6 Juni", "6 - 4 Juni"),
    html.replace("4 - 6 Juni", "30 - 31 Juni"),
    html.replace('rel="canonical"', 'rel="alternate"'),
    html.replace("</head>", '<base href="https://elsewhere.example.test/"></head>'),
    html.replace("</head>", "<title>Fixture | 4 - 6 Juni 2027 | Venue</title></head>"),
  ]) {
    const preview = diagnose(body);
    assert.equal(preview.requiredCollectionComplete, false);
    assert.equal(preview.steps[0].reason, "editionEvidence");
    assert.deepEqual(preview.observations, {});
  }
});

test("a missing or contradictory day, role, act route or label blocks both billing observations", () => {
  const cases = {
    missingDay: html.replace('class="day"><h3>Sonntag', 'class="other"><h3>Sonntag'),
    duplicateDay: html.replace("Samstag, 5. Juni", "Freitag, 4. Juni"),
    wrongWeekday: html.replace("Freitag, 4. Juni", "Montag, 4. Juni"),
    foreignRoute: html.replace(
      "/artists/opening",
      "https://elsewhere.example.test/artists/opening",
    ),
    wrongRoute: html.replace("/artists/opening", "/archive/opening"),
    duplicateRoute: html.replace("/artists/opening", "/artists/FEATURED/"),
    queryRoute: html.replace("/artists/opening", "/artists/opening?share=true"),
    conflictingLogo: html.replace('alt="Logo Feature Billing"', 'alt="Logo Another Artist"'),
    noLogoAlt: html.replace('alt="Logo Feature Billing"', ""),
    conflictingLogoAria: html.replace('class="logo"', 'class="logo" aria-label="Different Artist"'),
    alternativeLogoLabel: html.replace('class="logo"', 'class="logo" aria-labelledby="unknown"'),
    mixedLogo: html.replace(
      'alt="Logo Feature Billing">',
      'alt="Logo Feature Billing"><span>Feature Billing</span>',
    ),
    duplicateName: html.replace("Opening Act", "Feature Billing"),
    noRole: html.replace('aria-label="Guests"', ""),
    unknownRole: html.replace('aria-label="Guests"', 'aria-label="Other"'),
    twoRoles: html.replace(guest, `<div aria-label="Top">${guest}</div>`),
    orphanAct: html.replace("</main>", act("orphan", "Orphan Act") + "</main>"),
    hiddenAct: html.replace(ordinary, ordinary.replace("<a ", "<a hidden ")),
    disabled: html.replace(opening, opening.replace("<a ", '<a aria-disabled="true" ')),
    conflictingAnchorTitle: html.replace(opening, opening.replace("<a ", '<a title="Other Act" ')),
    alternativeLabel: html.replace(opening, opening.replace("<a ", '<a aria-labelledby="" ')),
  };
  for (const [label, body] of Object.entries(cases)) {
    const preview = diagnose(body);
    assert.equal(preview.requiredCollectionComplete, false, label);
    assert.equal(preview.steps[0].reason, "fieldEvidence", label);
    assert.deepEqual(preview.observations, {}, label);
  }
});

test("rendered billing preserves line-break spaces without splitting inline words", () => {
  for (const [markup, expected, status] of [
    ["Opening<br>Act", "Opening Act", "noChanges"],
    ["Open<em>ing</em> Act", "Opening Act", "noChanges"],
    ["Open<br>ing Act", "Open ing Act", "blocked"],
  ]) {
    const preview = diagnose(html.replace("Opening Act", markup));
    assert.equal(preview.observations.lineup.value[0], expected);
    assert.equal(compare(preview).status, status);
  }
});

test("a billed artist route must be covered by the configured visual selector", () => {
  for (const suffix of ["", "?ref=lineup"]) {
    const omitted = `<a href="/artists/extra${suffix}"><span>New addition</span></a>`;
    const preview = diagnose(html.replace(opening, opening + omitted));
    assert.equal(preview.requiredCollectionComplete, false);
    assert.equal(preview.steps[0].reason, "fieldEvidence");
    assert.deepEqual(preview.observations, {});
  }
  const links =
    '<a href="/schedule">Schedule</a><a href="/artists/hidden" hidden>Hidden layout</a>' +
    '<a href="https://elsewhere.example.test/artists/foreign">News link</a>';
  assert.equal(compare(diagnose(html.replace(opening, opening + links))).status, "noChanges");
});

test("unknown billing wrappers cannot hide a visible artist route inside an accepted day", () => {
  const endOfDay = ordinary + "</div></section>";
  const newBilling =
    '<div aria-label="Special Guests"><a href="/artists/newcomer">New addition</a></div>';
  const altered = html.replace(endOfDay, ordinary + "</div>" + newBilling + "</section>");
  assert.notEqual(altered, html);
  const preview = diagnose(altered);
  assert.equal(preview.requiredCollectionComplete, false);
  assert.equal(preview.steps[0].reason, "fieldEvidence");
  assert.deepEqual(preview.observations, {});
});

test("relative route coverage uses the exact canonical document path without admitting relative act proof", () => {
  const pageUrl = url + "/";
  const path = "/edition/";
  const spec = structuredClone(recipe);
  spec.steps[0].groupedLineup.artistPathPrefix = path + "artists/";
  const page = html.replace(url, pageUrl).replaceAll('href="/artists/', 'href="/edition/artists/');
  const read = (body) =>
    diagnoseRecipeReplay({ ...binding, entryPath: path, documentPaths: [path] }, spec, [
      { ...capture(body), url: pageUrl },
    ]);
  assert.equal(compare(read(page)).status, "noChanges");
  for (const body of [
    page.replace(
      "<span>Opening Act</span></a>",
      '<span>Opening Act</span></a><a href="artists/newcomer">New addition</a>',
    ),
    page.replace('href="/edition/artists/opening"', 'href="artists/opening"'),
  ]) {
    const preview = read(body);
    assert.equal(preview.requiredCollectionComplete, false);
    assert.equal(preview.steps[0].reason, "fieldEvidence");
    assert.deepEqual(preview.observations, {});
  }
});

test("offline no-op requires unique exact aliases, unchanged membership and unchanged billing", () => {
  const preview = diagnose(html);
  assert.deepEqual(
    compare(preview, canonical, [
      ...artists,
      { id: "unlisted-artist", slug: "unlisted-artist", name: "Feature Billing", aliases: [] },
    ]),
    { status: "blocked", reason: "groupedLineupIdentityUnproven" },
  );
  assert.deepEqual(compare(preview, canonical.slice(0, -1)), {
    status: "blocked",
    reason: "groupedLineupMembershipChanged",
  });
  assert.deepEqual(compare(diagnose(html.replace(ordinary, ""))), {
    status: "blocked",
    reason: "groupedLineupMembershipChanged",
  });
  assert.deepEqual(compare(diagnose(html.replace('aria-label="Guests"', 'aria-label="Top"'))), {
    status: "blocked",
    reason: "groupedLineupBillingChanged",
  });
  assert.deepEqual(
    compareGroupedLineup(preview, { ...dates, endDate: "2027-06-07" }, canonical, artists),
    {
      status: "blocked",
      reason: "groupedLineupDatesChanged",
    },
  );
});

test("single-document migration retains the offline-only result and exact registered source", () => {
  const name = "Fixture Festival";
  const input = {
    sourceId: "source-fixture",
    editionId: "edition-fixture",
    source: {
      festivalSlug: "fixture",
      url,
      strategies: ["html_fallback"],
      refreshPolicy: "daily",
      enabled: true,
      editionYear: 2027,
    },
    baseline: {
      slug: "fixture",
      name,
      country: "Germany",
      headliners: [artists[1].name, artists[0].name],
      lineup: [artists[4].name, artists[3].name, artists[2].name],
      officialUrl: url,
      status: "confirmed",
      editionYear: 2027,
      ticketStatus: "unknown",
      updatedAt: observedAt,
      genres: [],
      ...dates,
    },
    artists,
    binding,
    recipe,
    captures: [capture(html)],
    replayAt,
    expiresAt,
    reviewedLineup: {
      lineup: canonical,
      completeness: "PARTIAL",
      finalLineupFingerprint: null,
      identities: [],
      selection: [],
    },
  };
  const revisions = { legacy: "a".repeat(40), recipe: "b".repeat(40) };
  const report = reportSingleDocumentMigrationCase(input, revisions);
  assert.equal(report.migrationStatus, "blocked");
  assert.equal(report.recipeGroupedLineupDecision.status, "noChanges");
  assert.equal(report.lineupIdentities.recipe.length, 5);
  assert.equal(report.lineupEdition.downstreamWork.recipe, "noEligiblePublication");
  assert.deepEqual(report.lineupEdition.recipe.observed, dates);
  assert.throws(
    () =>
      reportSingleDocumentMigrationCase(
        { ...input, source: { ...input.source, fetchUrl: url } },
        revisions,
      ),
    /exact direct registered source/,
  );
  assert.throws(() =>
    validateRecipePair({ ...binding, documentPaths: ["/edition", "/extra"] }, recipe),
  );
});

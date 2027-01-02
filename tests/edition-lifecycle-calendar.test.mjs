import CatalogLink from "../components/CatalogLink.tsx";
import { readEditionAttendance } from "../lib/planner-storage.ts";
import { personalCalendar } from "../lib/personal-calendar.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { transform } from "esbuild";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as planning from "../lib/planning.ts";
import * as lifecycle from "../lib/edition-lifecycle.ts";
import * as language from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { FestivalLocationMap } from "../components/FestivalLocationMap.tsx";
import { FestivalViews } from "../components/FestivalViews.tsx";
import { PlaylistRosterNotice } from "../components/PlaylistRosterNotice.tsx";
import { FestivalSections } from "../components/FestivalSections.tsx";
import { FestivalCalendar } from "../components/PlanningTools.tsx";
import { festival } from "./support/catalog.ts";

const notice = {
  festivalSlug: "rock-en-seine",
  editionYear: 2027,
  lifecycle: "hiatus",
  announcedReturnYear: 2028,
  alternativeEvent: "under_consideration",
  sourceUrl: "https://www.rockenseine.com/",
  observedAt: "2026-11-22T18:56:40.000Z",
  approvedAt: "2026-11-22T19:00:00.000Z",
};
const paused = {
  ...festival,
  slug: "rock-en-seine",
  name: "Rock en Seine",
  editionYear: 2027,
  officialUrl: notice.sourceUrl,
  startDate: "2027-08-25",
  endDate: "2027-08-29",
  editionLifecycle: notice,
};
const active = {
  ...festival,
  slug: "other-event",
  name: "Other Event",
  startDate: "2027-08-27",
  endDate: "2027-08-28",
};
const render = (locale, element) =>
  renderToStaticMarkup(
    h(
      language.LanguageProvider,
      { initialLanguage: locale },
      h(LocalPlannerProvider, null, element),
    ),
  );
const payload = (html) =>
  decodeURIComponent(html.match(/href="data:text\/calendar;charset=utf-8,([^"]+)"/)[1]);

test("mixed and all-paused exports never create scheduled events for a hiatus; raw facts preserved", () => {
  const before = structuredClone(paused);
  for (const items of [[paused], [active, paused], [paused, active]]) {
    const ics = planning.calendarFile(items);
    assert.doesNotMatch(ics, /rock-en-seine|20270825|20270830|Rock en Seine/);
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, items.includes(active) ? 1 : 0);
    if (items.includes(active)) assert.match(ics, /DTEND;VALUE=DATE:20270829/);
  }
  assert.equal(planning.calendarEligible(paused), false);
  assert.equal(planning.calendarUrls(paused), null);
  assert.deepEqual(paused, before);
  assert.ok(planning.calendarUrls({ ...paused, editionLifecycle: undefined }));
});
test("bad dates and malformed or transferred lifecycle never advertise calendar actions", () => {
  for (const dates of [
    { startDate: undefined },
    { startDate: "2027-02-29" },
    { startDate: "2027-08-25", endDate: "2027-08-01" },
    { endDate: "broken" },
  ]) {
    const item = { ...active, ...dates };
    assert.equal(planning.calendarEligible(item), false);
    assert.equal(planning.calendarUrls(item), null);
    assert.doesNotMatch(planning.calendarFile([item]), /BEGIN:VEVENT/);
  }
  for (const item of [
    { ...paused, slug: "foreign" },
    { ...paused, editionYear: 2028 },
    { ...paused, officialUrl: "https://foreign.invalid/" },
    { ...paused, editionLifecycle: { ...notice, reviewState: "pending" } },
    { ...paused, editionLifecycle: null },
  ]) {
    for (const read of [
      planning.calendarEligible,
      planning.calendarUrls,
      (item) => planning.calendarFile([item]),
    ])
      assert.throws(() => read(item));
  }
});

// Exercise the real JSX of the planner pages with a ready saved plan (SSR provider is not hydrated).
const require = createRequire(import.meta.url);
const component = async (name) => {
  const source = await readFile(new URL(`../components/${name}.tsx`, import.meta.url), "utf8");
  const options = { loader: "tsx", jsx: "automatic", format: "cjs", target: "es2022" };
  return (await transform(source, options)).code;
};
const plannerPage = await component("PlannerPage");
const playlistBuilder = await component("PlaylistBuilder");
function readyPage(code, name, items, locale, overrides, props) {
  const preferences = {
    ready: true,
    favoriteFestivals: [paused.slug, active.slug],
    attendance: { [paused.slug]: "going", [active.slug]: "maybe" },
    playlistFestivals: items.map((f) => f.slug),
    favoriteArtists: [],
    tripBudgets: {},
    ...overrides,
  };
  const planner = {
    ...preferences,
    editionAttendance: (slug, year) => readEditionAttendance(preferences, slug, year),
    setEditionAttendance() {
      throw new Error("Rendering must not rewrite attendance");
    },
  };
  const before = structuredClone(preferences);
  const deps = {
    react: require("react"),
    "react/jsx-runtime": require("react/jsx-runtime"),
    "./CatalogLink": { __esModule: true, default: CatalogLink },
    "@/lib/planning": planning,
    "@/lib/catalog/public-history-copy": require("../lib/catalog/public-history-copy.ts"),
    "@/lib/product-events": { sendProductEvent: () => undefined },
    "@/lib/discovery-sort": require("../lib/discovery-sort.ts"),
    "@/lib/favorite-artists": require("../lib/favorite-artists.ts"),
    "@/lib/planner-return": {},
    "@/lib/home-payload": {},
    "@/lib/playlist-depth": require("../lib/playlist-depth.ts"),
    "@/lib/playlist-selection": require("../lib/playlist-selection.ts"),
    "@/lib/edition-lifecycle": lifecycle,
    "@/lib/festival-count": require("../lib/festival-count.ts"),
    "@/lib/festival-dates": require("../lib/festival-dates.ts"),
    "@/lib/festival-place": require("../lib/festival-place.ts"),
    "@/lib/personal-calendar": require("../lib/personal-calendar.ts"),
    "@/lib/planner-views": require("../lib/planner-views.ts"),
    "@/lib/trip-budget": require("../lib/trip-budget.ts"),
    "./LanguageProvider": language,
    "./LocalPlanner": { useLocalPlanner: () => planner, UnsavedPlanNotice: () => null },
    "./PlannerHeading": { PlannerHeading: () => null },
    "./PlannerReset": { PlannerReset: () => null },
    "./AccountSyncPanel": { AccountSyncPanel: () => null },
    "./SearchableChoices": require("../components/SearchableChoices.tsx"),
    "./SeasonNavigation": { SeasonNavigation: () => null },
    "./PlaylistRosterNotice": { PlaylistRosterNotice },
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => {
      assert.ok(Object.hasOwn(deps, id), id);
      return deps[id];
    },
    module,
    module.exports,
  );
  const html = render(locale, h(module.exports[name], { festivals: items, ...props }));
  assert.deepEqual(preferences, before);
  return html;
}
const readyPlanner = (items, locale, overrides) =>
  readyPage(plannerPage, "PlannerPage", items, locale, overrides, { years: [] });
const readyPlaylist = (items, locale, overrides, catalogOverrides) =>
  readyPage(playlistBuilder, "PlaylistBuilder", items, locale, overrides, {
    artists: [
      { slug: "sample-artist", name: "Sample Artist" },
      { slug: "paused-only", name: "Paused Only Headliner" },
    ],
    lineups: {
      artistSlugsByFestival: { [active.slug]: ["sample-artist"], [paused.slug]: ["paused-only"] },
      legacyFavoriteSlugs: {},
    },
    ...catalogOverrides,
  });
for (const locale of ["en", "de", "ru"]) {
  test(`saved festivals link to the confirmed edition or fall back to the series in ${locale}`, () => {
    const items = [
      paused,
      { ...active, editionYear: 2028, startDate: undefined, endDate: undefined },
    ];
    const html = readyPlanner(items, locale);
    assert.match(html, /href="\/festivals\/rock-en-seine\/2027\/?"[^>]*>Rock en Seine</);
    assert.match(html, /href="\/festivals\/other-event\/2028\/?"[^>]*>Other Event</);

    const unknown = readyPlanner([{ ...active, editionYear: undefined }], locale);
    assert.match(unknown, /href="\/festivals\/other-event\/?"[^>]*>Other Event</);
  });
}

const plannerCounts = {
  en: { 1: ["1 saved festival", "1 artist"], 2: ["2 saved festivals", "2 artists"] },
  de: {
    1: ["1 gespeichertes Festival", "1 Künstler"],
    2: ["2 gespeicherte Festivals", "2 Künstler"],
  },
  ru: {
    1: ["1 сохранённый фестиваль", "1 артист"],
    2: ["2 сохранённых фестиваля", "2 артиста"],
    5: ["5 сохранённых фестивалей", "5 артистов"],
    11: ["11 сохранённых фестивалей", "11 артистов"],
    21: ["21 сохранённый фестиваль", "21 артист"],
    22: ["22 сохранённых фестиваля", "22 артиста"],
  },
};
for (const [locale, expected] of Object.entries(plannerCounts)) {
  test(`the planner counts saved festivals and selected artists grammatically in ${locale}`, () => {
    const rendered = Object.keys(expected).map((count) => {
      const slugs = Array.from({ length: Number(count) }, (_, index) => `counted-${index}`);
      const items = slugs.map((slug) => ({ ...active, slug }));
      const saved = { favoriteFestivals: slugs, attendance: {} };
      const pages = [
        readyPlanner(items, locale, saved),
        readyPlaylist(items, locale, saved, {
          artists: slugs.map((slug) => ({ slug, name: slug })),
          lineups: {
            artistSlugsByFestival: Object.fromEntries(slugs.map((slug) => [slug, [slug]])),
            legacyFavoriteSlugs: {},
          },
        }),
      ];
      return [count, pages.map((html) => html.match(/<(?:h2 id[^>]*|small)>(\d+ [^<]*)</)[1])];
    });
    assert.deepEqual(Object.fromEntries(rendered), expected);
  });
}

for (const locale of ["en", "de", "ru"]) {
  test(`actual calendar view omits hiatus scheduling but preserves geographic discovery in ${locale}`, () => {
    const html = render(locale, h(FestivalViews, { festivals: [paused, active] }));
    const grid = html.match(/<ul class="calendarGrid"[^]*?<\/ul>/)[0];
    assert.doesNotMatch(grid, /Rock en Seine|2027-08-25/);
    assert.match(grid, /Other Event/);
    assert.doesNotMatch(payload(html), /Rock en Seine/);
    // The map remains a geographic link, not a schedule assertion.
    const map = render(locale, h(FestivalLocationMap, { festivals: [paused, active] }));
    assert.match(map, /Rock en Seine/);
    const empty = render(locale, h(FestivalViews, { festivals: [paused] }));
    assert.doesNotMatch(empty, /dateTime="2027-08-25"/);
    assert.doesNotMatch(empty, /class="monthNav"|download="loud-weekend-festivals\.ics"/);
  });
  test(`planning downloads use the edition year rather than the current season in ${locale}`, () => {
    const item = { ...active, editionYear: 2028, startDate: "2028-07-03", endDate: "2028-07-05" };
    const html = render(locale, h(FestivalCalendar, { item }));
    assert.match(html, /download="other-event-2028\.ics"/);
    assert.match(html, /download="other-event-apple-calendar-2028\.ics"/);
    assert.match(payload(html), /UID:other-event-2028@festival-radar/);
    const withoutYear = render(
      locale,
      h(FestivalCalendar, { item: { ...item, editionYear: undefined } }),
    );
    assert.match(withoutYear, /download="other-event\.ics"/);
    assert.match(payload(withoutYear), /UID:other-event-unknown-edition@festival-radar/);
  });
  test(`the local planner labels only the exported editions in ${locale}`, () => {
    const otherYear = {
      ...active,
      editionYear: 2028,
      startDate: "2028-08-27",
      endDate: "2028-08-28",
    };
    const seasonAttendance = { ["2028:" + otherYear.slug]: "maybe" };
    const single = readyPlanner([paused, otherYear], locale, { seasonAttendance });
    assert.match(single, /download="loud-weekend-2028\.ics"/);
    assert.match(payload(single), /UID:other-event-2028@festival-radar/);
    assert.doesNotMatch(payload(single), /rock-en-seine/);
    const mixed = readyPlanner([{ ...paused, editionLifecycle: undefined }, otherYear], locale, {
      seasonAttendance,
    });
    assert.match(mixed, /download="loud-weekend\.ics"/);
    assert.match(payload(mixed), /UID:rock-en-seine-2027@festival-radar/);
    assert.match(payload(mixed), /UID:other-event-2028@festival-radar/);
    const unknown = readyPlanner([{ ...otherYear, editionYear: undefined }], locale);
    assert.doesNotMatch(unknown, /data:text\/calendar/);
  });
  test(`the planner offers playlist festivals by name in ${locale}`, () => {
    const items = ["Zeta Fest", "Ärger Fest", "Beta Fest"].map((name, index) => ({
      ...active,
      slug: `fest-${index}`,
      name,
    }));
    const lineups = {
      artistSlugsByFestival: Object.fromEntries(items.map(({ slug }) => [slug, ["sample-artist"]])),
      legacyFavoriteSlugs: {},
    };
    const [, grid] = readyPlaylist(items, locale, {}, { lineups }).match(
      /<div class="playlistFestivalGrid">(.*?)<\/div>/,
    );
    assert.deepEqual(
      [...grid.matchAll(/<span>(.*?)<\/span>/g)].map(([, name]) => name),
      ["Ärger Fest", "Beta Fest", "Zeta Fest"],
    );
  });
  test(`the saved plan follows the calendar, then the name, with undated rows last in ${locale}`, () => {
    const saved = (name, startDate, overrides) => ({
      ...active,
      slug: name.toLowerCase().replaceAll(" ", "-"),
      name,
      startDate,
      endDate: startDate,
      ...overrides,
    });
    const items = [
      saved("Zulu Undated"),
      saved("Late Fest", "2028-01-05", { editionYear: 2028 }),
      paused,
      saved("Zeta Fest", "2027-09-10"),
      saved("Ärger Fest", "2027-09-10"),
      saved("Alpha Undated"),
    ];
    const favoriteFestivals = items.map(({ slug }) => slug);
    const seasonAttendance = { "2028:late-fest": "maybe" };
    const attendance = { "zeta-fest": "going", "ärger-fest": "going" };
    const html = readyPlanner(items, locale, { favoriteFestivals, attendance, seasonAttendance });
    assert.deepEqual(
      [...html.matchAll(/<h2>(\d+)|<h3><a[^>]*>(.*?)<\/a>/g)].map(([, year, name]) => year ?? name),
      [
        "2027",
        "Ärger Fest",
        "Zeta Fest",
        "Alpha Undated",
        "Rock en Seine",
        "Zulu Undated",
        "2028",
        "Late Fest",
      ],
    );
    assert.deepEqual(
      [...payload(html).matchAll(/^UID:(.*)-\d{4}@/gm)].map(([, slug]) => slug),
      ["ärger-fest", "zeta-fest", "late-fest"],
    );
  });
  test(`the festival page suppresses calendar and timetable during a hiatus in ${locale}`, () => {
    const timetable = [
      {
        date: paused.startDate,
        stage: "Stage",
        start: "18:00",
        artist: "Sample Artist",
        timeZone: "Europe/Paris",
        status: "scheduled",
        sourceUrl: notice.sourceUrl,
        observedAt: notice.observedAt,
      },
    ];
    const sections = (item) =>
      render(
        locale,
        h(FestivalSections, {
          item: { ...item, timetable },
          artistSlugs: {},
          arrivalFacts: [],
          campingFacts: [],
        }),
      );
    assert.doesNotMatch(sections(paused), /data:text\/calendar|calendar.google.com|timetable/);
    const normal = sections({ ...paused, editionLifecycle: undefined });
    assert.match(normal, /data:text\/calendar/);
    assert.match(normal, /timetable/);
  });
  test(
    `actual ready planner keeps saved hiatus preferences without old ` +
      `dates or calendar download in ${locale}`,
    () => {
      const html = readyPlanner([paused], locale);
      assert.match(html, /Rock en Seine/);
      assert.ok(html.includes(language.translate(locale, "editionHiatus")));
      assert.doesNotMatch(html, /2027-08-25|data:text\/calendar/);
      assert.doesNotMatch(html, /<select[^>]*disabled=""/);
      assert.match(html, /<option value=""[^>]*>/);
      assert.match(html, /<option value="going" disabled="" selected=""/);
      const mixed = readyPlanner([paused, active], locale);
      assert.doesNotMatch(payload(mixed), /Rock en Seine|20270825/);
      assert.match(payload(mixed), /Other Event/);
    },
  );
}

for (const locale of ["en", "de", "ru"])
  test(`the plan names overlaps and costs, and explains the calendar file in ${locale}`, () => {
    const first = { ...active, startDate: "2027-06-02", endDate: "2027-06-05" };
    const second = { ...first, slug: "second", name: "Second Event", startDate: "2027-06-05" };
    const undated = { ...active, slug: "undated", startDate: undefined, endDate: undefined };
    const items = [first, second, undated];
    const saved = {
      favoriteFestivals: items.map(({ slug }) => slug),
      attendance: {},
      tripBudgets: {
        "second:2027": { currency: "EUR", people: 2, nights: 0, days: 0, ticket: 10000 },
      },
    };
    const paragraphs = (html) =>
      [...html.matchAll(/<p[^>]*>([^<]*)<\/p>/g)].map(([, text]) => text);

    const unmarked = readyPlanner(items, locale, saved);
    assert.doesNotMatch(unmarked, /class="risk"|data:text\/calendar/);
    // The hint names the choices as the control does.
    const hint = paragraphs(unmarked).at(-1);
    for (const value of ["going", "maybe"])
      assert.ok(hint.includes(unmarked.match(`<option value="${value}">([^<]+)`)[1]), hint);
    assert.match(unmarked, /href="\/planner\/budget\/?\?edition=second%3A2027"[^>]*>[^<]*200/);

    const attendance = { [first.slug]: "going", second: "maybe", undated: "going" };
    const marked = readyPlanner(items, locale, { ...saved, attendance });
    const [overlap] = marked.match(/<p class="risk">[^<]*<\/p>/);
    assert.match(overlap, /Other Event: .*5/);
    assert.ok(marked.indexOf(">Second Event<") < marked.indexOf(overlap));
    assert.notEqual(paragraphs(marked).at(-1), hint);
    assert.equal(payload(marked).match(/BEGIN:VEVENT/g).length, 2);

    // Without any dates there is no file, and the same sentence says why.
    const noDates = readyPlanner(items, locale, { ...saved, attendance: { undated: "maybe" } });
    assert.doesNotMatch(noDates, /data:text\/calendar/);
    assert.equal(paragraphs(noDates).at(-1), paragraphs(marked).at(-1));
  });

for (const locale of ["en", "de", "ru"])
  test(`planner playlist disables paused rosters and preserves active selection in ${locale}`, () => {
    const stale = {
      ...paused,
      headliners: ["Paused Only Headliner"],
      lineup: ["Paused Only Support"],
    };
    const empty = readyPlaylist([stale], locale);
    assert.doesNotMatch(empty, /data:text\/plain|Paused Only|selection-playlist/);
    assert.match(empty, /type="checkbox" disabled=""\/>/);
    assert.doesNotMatch(empty, /checked=""/);
    const mixed = readyPlaylist([stale, active], locale);
    const exported = decodeURIComponent(
      mixed.match(/href="data:text\/plain;charset=utf-8,([^"]+)"/)[1],
    );
    assert.equal(exported, "Sample Artist");
    assert.doesNotMatch(mixed, /Paused Only/);
    assert.equal(
      (mixed.match(/<div class="playlistFestivalGrid">(.*?)<\/div>/)[1].match(/checked=""/g) || [])
        .length,
      1,
    );
  });

for (const [locale, noEdition, noArtists] of [
  ["en", "No current edition", "No artists listed"],
  ["de", "Keine aktuelle Ausgabe", "Keine Künstler gelistet"],
  ["ru", "Нет текущего выпуска", "Артисты не указаны"],
])
  test(`planner tells an empty roster from a hiatus and a missing edition in ${locale}`, () => {
    const missing = { ...active, slug: "missing", name: "Missing Edition", editionYear: undefined };
    const empty = { ...active, slug: "empty", name: "Empty Roster" };
    const nothingSaved = { favoriteFestivals: [], attendance: {} };
    const html = readyPlaylist([empty, missing, paused], locale, nothingSaved);
    const notes = [...html.matchAll(/<span>([^<]+ — [^<]+)<\/span>/g)].map(([, note]) => note);
    assert.equal(notes.length, 3);
    assert.deepEqual(notes.slice(0, 2), [
      `Empty Roster — ${noArtists}`,
      `Missing Edition — ${noEdition}`,
    ]);
    assert.match(notes[2], /^Rock en Seine — /);
    assert.doesNotMatch(notes[2], new RegExp(noArtists));
    const [, notice] = html.match(/<div role="status">(.*?)<\/div>/);
    assert.match(notice, /Empty Roster/);
    assert.doesNotMatch(notice, /Rock en Seine|Missing Edition/);
  });

for (const locale of ["en", "de", "ru"]) {
  test(`planner export keeps distinct IDs and labels for homonyms in ${locale}`, () => {
    const homonyms = [
      { slug: "echo-a", name: "Echo" },
      { slug: "echo-b", name: "Echo" },
    ];
    const catalog = {
      artists: homonyms,
      lineups: {
        artistSlugsByFestival: { [active.slug]: homonyms.map(({ slug }) => slug) },
        legacyFavoriteSlugs: {},
      },
    };
    for (const excluded of [[], ["echo-a"]]) {
      const html = readyPlaylist([active], locale, { playlistExcludedArtists: excluded }, catalog);
      assert.match(html, /Echo \(echo-a\)/);
      assert.match(html, /Echo \(echo-b\)/);
      const json = html.match(/href="data:application\/json;charset=utf-8,([^"]+)"/)[1];
      assert.deepEqual(JSON.parse(decodeURIComponent(json)), {
        version: 1,
        editions: [{ festivalSlug: active.slug, editionYear: active.editionYear }],
        artists: homonyms
          .filter(({ slug }) => !excluded.includes(slug))
          .map((artist) => ({ ...artist, label: `Echo (${artist.slug})` })),
      });
    }
  });
}

test("an approved hiatus cannot create a personal-calendar conflict or erase attendance", () => {
  const current = { ...active, startDate: paused.startDate, endDate: paused.endDate };
  const saved = Object.freeze({ [paused.slug]: "going", [current.slug]: "maybe" });
  const attendance = (slug) => saved[slug];
  assert.equal(
    personalCalendar([{ ...paused, editionLifecycle: undefined }, current], attendance).conflicts
      .length,
    1,
  );
  assert.deepEqual(personalCalendar([paused, current], attendance), {
    dated: [current],
    undated: [],
    conflicts: [],
  });
  assert.equal(saved[paused.slug], "going");
});

for (const locale of ["en", "de", "ru"]) {
  test(`ready planner does not use attendance from a different edition in ${locale}`, () => {
    const upcoming = {
      ...active,
      editionYear: 2028,
      startDate: "2028-08-27",
      endDate: "2028-08-28",
    };
    const legacyOnly = {
      favoriteFestivals: [],
      attendance: { [active.slug]: "going" },
    };
    assert.doesNotMatch(readyPlanner([upcoming], locale, legacyOnly), />Other Event<\/a>/);
    assert.doesNotMatch(
      readyPlanner([{ ...upcoming, editionYear: undefined }], locale, legacyOnly),
      />Other Event<\/a>/,
    );
    const current = readyPlanner([active], locale, legacyOnly);
    assert.match(current, /<option value="going" selected=""/);
    assert.match(payload(current), /UID:other-event-2027@festival-radar/);

    const bothSeasons = { ...legacyOnly, seasonAttendance: { ["2028:" + active.slug]: "maybe" } };
    const future = readyPlanner([upcoming], locale, bothSeasons);
    assert.match(future, /<option value="maybe" selected=""/);
    assert.match(payload(future), /UID:other-event-2028@festival-radar/);
    assert.match(readyPlanner([active], locale, bothSeasons), /<option value="going" selected=""/);
  });
}

for (const locale of ["en", "de", "ru"]) {
  test(`planner ICS contains only explicit Going and Maybe choices (${locale})`, () => {
    const maybe = { ...active, slug: "maybe-event", name: "Maybe Event" };
    const declined = { ...active, slug: "declined-event", name: "Declined Event" };
    const favorite = { ...active, slug: "favorite-only", name: "Favorite Only" };
    const items = [active, maybe, declined, favorite, paused];
    const html = readyPlanner(items, locale, {
      favoriteFestivals: [declined.slug, favorite.slug],
      attendance: { [active.slug]: "going", [maybe.slug]: "maybe", [declined.slug]: "not-going" },
    });
    const ics = payload(html);
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 2);
    assert.match(ics, /UID:other-event-2027@festival-radar/);
    assert.match(ics, /UID:maybe-event-2027@festival-radar/);
    assert.match(ics, /DTSTART;VALUE=DATE:20270827\r\nDTEND;VALUE=DATE:20270829/);
    assert.doesNotMatch(ics, /declined-event|favorite-only|rock-en-seine/);
    assert.match(html, />Declined Event<\/a>/);
    assert.match(html, />Favorite Only<\/a>/);
    assert.doesNotMatch(
      readyPlanner([declined, favorite], locale, {
        favoriteFestivals: [declined.slug, favorite.slug],
        attendance: { [declined.slug]: "not-going" },
      }),
      /data:text\/calendar/,
    );
  });
}

const { code: seasonCode } = await transform(
  await readFile(new URL("../components/SeasonPlan.tsx", import.meta.url), "utf8"),
  { loader: "tsx", jsx: "automatic", format: "cjs", target: "es2022" },
);

for (const [locale, leftOut, unknown, hiatus] of [
  ["en", "Left out of the season calendar:", "No confirmed dates yet", "Edition on hiatus"],
  ["de", "Nicht im Saisonkalender enthalten:", "Termine offen", "Festivalausgabe pausiert"],
  ["ru", "Не вошли в календарь сезона:", "Даты уточняются", "Фестиваль на паузе"],
]) {
  test(`season ICS needs published dates only and names each marked festival it leaves out (${locale})`, () => {
    const seasonModule = { exports: {} };
    const statuses = {
      [active.slug]: "going",
      "maybe-event": "maybe",
      "declined-event": "not-going",
      "no-evidence": "going",
      "no-dates": "maybe",
      "wrong-year": "going",
      [paused.slug]: "going",
    };
    const deps = {
      "react/jsx-runtime": require("react/jsx-runtime"),
      "@/lib/planning": planning,
      "@/lib/edition-lifecycle": lifecycle,
      "@/lib/festival-dates": require("../lib/festival-dates.ts"),
      "./LanguageProvider": language,
      "./LocalPlanner": {
        useLocalPlanner: () => ({
          ready: true,
          editionAttendance: (slug, year) => (year === 2027 ? statuses[slug] : undefined),
        }),
      },
    };
    new Function("require", "module", "exports", seasonCode)(
      (id) => {
        assert.ok(Object.hasOwn(deps, id), id);
        return deps[id];
      },
      seasonModule,
      seasonModule.exports,
    );
    const verified = { ...active, provenance: [{ field: "dates" }] };
    const items = [
      verified,
      { ...verified, slug: "maybe-event" },
      { ...verified, slug: "declined-event" },
      { ...verified, slug: "favorite-only" },
      { ...verified, slug: "no-evidence", provenance: [] },
      { ...verified, slug: "no-dates", name: "Dateless", startDate: undefined, endDate: undefined },
      { ...verified, slug: "wrong-year", name: "Other Year", editionYear: 2026 },
      { ...paused, provenance: verified.provenance },
    ];
    const calendar = (rows) =>
      render(locale, h(seasonModule.exports.SeasonCalendar, { items: rows, year: 2027 }));
    const html = calendar(items);
    assert.match(html, /download="loud-weekend-2027-plan\.ics"/);
    const ics = payload(html);
    assert.equal((ics.match(/BEGIN:VEVENT/g) || []).length, 3);
    assert.match(ics, /UID:other-event-2027@festival-radar/);
    assert.match(ics, /UID:maybe-event-2027@festival-radar/);
    assert.match(ics, /UID:no-evidence-2027@festival-radar/);
    assert.match(ics, /DTSTART;VALUE=DATE:20270827\r\nDTEND;VALUE=DATE:20270829/);
    assert.doesNotMatch(ics, /declined-event|favorite-only|no-dates|wrong-year|rock-en-seine/);
    assert.ok(html.includes(`<p>${leftOut}</p>`));
    const named = [...html.matchAll(/<li>(.*?)<\/li>/g)].map(([, row]) => row);
    assert.deepEqual(named, [
      `Dateless — ${unknown}`,
      `Other Year — ${unknown}`,
      `Rock en Seine — ${hiatus}`,
    ]);
    assert.ok(!calendar([verified]).includes(leftOut));
    assert.ok(calendar([items[5]]).includes(`Dateless — ${unknown}`), "also without a download");
  });
}

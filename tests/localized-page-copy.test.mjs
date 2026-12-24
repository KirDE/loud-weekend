import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { CorrectionReportForm } from "../components/CorrectionReportForm.tsx";
import { EditionLifecycleNotice } from "../components/EditionLifecycleNotice.tsx";
import { FestivalComparison } from "../components/FestivalComparison.tsx";
import { FestivalDetail } from "../components/FestivalDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { PersonalCalendar } from "../components/PersonalCalendar.tsx";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { EditionAttendance } from "../components/SeasonPlan.tsx";
import { SiteInformation } from "../components/SiteInformation.tsx";
import { festivalDescription } from "../lib/seo.ts";
import { artist, catalogSeed, festival } from "./support/catalog.ts";

const [archived, current] = catalogSeed.editions;
const tracking = { ...archived, editionYear: 2028, recordState: "tracking" };
const html = (language, component, props) =>
  renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(LocalPlannerProvider, null, h(component, props)),
    ),
  );
const text = (...args) =>
  html(...args)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

const expected = {
  en: {
    current: "CURRENT EDITION",
    archived: "ARCHIVED EDITION",
    tracking: "TRACKING EDITION",
    noTimetable: "No verified timetable is available for this archived edition.",
    laterTimetable: "No verified timetable is published yet.",
    country: "Germany",
    origin: "Origin",
    distance: "km",
    logo: "Synthetic Fest logo",
  },
  de: {
    current: "AKTUELLE AUSGABE",
    archived: "ARCHIVIERTE AUSGABE",
    tracking: "AUSGABE IN BEOBACHTUNG",
    noTimetable: "Für diese archivierte Ausgabe liegt kein bestätigter Zeitplan vor.",
    laterTimetable: "Noch kein bestätigter Zeitplan veröffentlicht.",
    country: "Deutschland",
    origin: "Herkunft",
    distance: "km",
    logo: "Logo von Synthetic Fest",
  },
  ru: {
    current: "ТЕКУЩИЙ ВЫПУСК",
    archived: "АРХИВНЫЙ ВЫПУСК",
    tracking: "ОТСЛЕЖИВАЕМЫЙ ВЫПУСК",
    noTimetable: "Для этого архивного выпуска нет подтверждённого расписания.",
    laterTimetable: "Подтверждённое расписание пока не опубликовано.",
    country: "Германия",
    origin: "Происхождение",
    distance: "км",
    logo: "Логотип Synthetic Fest",
  },
};

for (const [language, t] of Object.entries(expected)) {
  test(`an edition page names its state in one grammatical phrase (${language})`, () => {
    for (const item of [archived, current, tracking]) {
      const page = html(language, FestivalEditionContent, { item });
      const eyebrow = page.match(/<div class="eyebrow">(.*?)<\/div>/)[1];
      assert.equal(eyebrow, `${t[item.recordState]} · Sample City, ${t.country}`);
    }
  });

  test(`an archived edition does not promise a later timetable (${language})`, () => {
    const page = text(language, FestivalEditionContent, { item: archived });
    assert.ok(page.includes(t.noTimetable));
    assert.ok(!page.includes(t.laterTimetable));
    const upcoming = text(language, FestivalEditionContent, { item: current });
    assert.ok(upcoming.includes(t.laterTimetable));
    assert.ok(!upcoming.includes(t.noTimetable));
  });

  test(`search descriptions and artist origins use translated country names (${language})`, () => {
    const place = `Sample City, ${t.country} · `;
    assert.ok(festivalDescription({ ...festival, country: "Germany" }, language).includes(place));
    const origin = (value) =>
      text(language, ArtistDetail, {
        artist: { ...artist, origin: value },
        legacySlugs: {},
        appearances: [],
      });
    assert.ok(origin("Germany").includes(`${t.origin}: ${t.country} `));
    for (const ambiguous of ["Sample City", "Georgia"])
      assert.ok(origin(ambiguous).includes(`${t.origin}: ${ambiguous} `));
  });

  test(`comparison distances and the logo text use the page language (${language})`, () => {
    const comparison = text(language, FestivalComparison, {
      festivals: [festival],
      origin: { latitude: 51, longitude: 10 },
      originLabel: "Sample origin",
      favorites: [],
    });
    assert.match(comparison, new RegExp(`Sample City · 111 ${t.distance} `));
    const detail = html(language, FestivalDetail, {
      item: { ...festival, hasLogo: true },
      festivals: [festival],
      artistSlugs: {},
    });
    assert.ok(detail.includes(`alt="${t.logo}"`));
  });

  test(`the FAQ points to the correction form by its visible name (${language})`, () => {
    const form = html(language, CorrectionReportForm, {
      identity: { target: "artist", slug: artist.slug },
    });
    const label = form.match(/<summary[^>]*>(.*?)<\/summary>/)[1];
    const answer = text(language, SiteInformation, { page: "faq" });
    assert.match(answer, new RegExp(`[“„«]${label}[”“»]`));
  });
}

test("Russian planner help names the attendance choice as its button does", () => {
  const choice = text("ru", EditionAttendance, { item: festival }).match(/Пойду|Иду/)[0];
  assert.ok(text("ru", PersonalCalendar, { festivals: [] }).includes(`«${choice}»`));
});

test("a Russian hiatus notice is about the festival, not about an editorial office", () => {
  const notice = text("ru", EditionLifecycleNotice, {
    item: {
      ...festival,
      editionLifecycle: {
        festivalSlug: festival.slug,
        editionYear: festival.editionYear,
        lifecycle: "hiatus",
        announcedReturnYear: null,
        alternativeEvent: null,
        sourceUrl: festival.officialUrl,
        observedAt: "2026-11-22T18:56:40.000Z",
        approvedAt: "2026-11-22T19:00:00.000Z",
      },
    },
  });
  assert.match(notice, /Фестиваль на паузе · 2027/);
  assert.doesNotMatch(notice, /редакци/i);
});

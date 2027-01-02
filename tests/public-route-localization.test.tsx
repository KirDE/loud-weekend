import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ArchiveContent,
  CountryContent,
  EditionYearContent,
  FestivalEditionContent,
  MonthContent,
  SharedPlanContent,
} from "../components/PublicCatalogPages";
import { LanguageProvider, translate, type Language } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { catalogSeed, festival } from "./support/catalog";

const provenance = [
  {
    field: "edition",
    url: festival.officialUrl,
    note: "Fixture",
    checkedAt: "2026-01-01T00:00:00Z",
  },
];
const [archived, current] = catalogSeed.editions.map((item) => ({ ...item, provenance }));
const tracking = {
  ...archived,
  editionYear: 2028,
  recordState: "tracking" as const,
  completeness: "tba" as const,
  status: "tba" as const,
  startDate: undefined,
  endDate: undefined,
  headliners: [],
  lineup: [],
};
const paused = {
  ...festival,
  slug: "paused-fest",
  name: "Paused Fest",
  city: "Pause City",
  editionLifecycle: {
    festivalSlug: "paused-fest",
    editionYear: 2027,
    lifecycle: "hiatus" as const,
    announcedReturnYear: null,
    alternativeEvent: null,
    sourceUrl: festival.officialUrl,
    observedAt: "2026-01-01T00:00:00.000Z",
    approvedAt: "2026-01-01T00:00:00.000Z",
  },
};
function render(language: Language, content: ReactNode) {
  return renderToStaticMarkup(
    <LanguageProvider initialLanguage={language}>
      <LocalPlannerProvider>{content}</LocalPlannerProvider>
    </LanguageProvider>,
  );
}

const expected = {
  de: {
    archive: "Archivierte und künftige Ausgaben",
    future: "Künftige Ausgaben",
    edition: "Festivalausgaben 2027",
    detail: "Line-up 2027",
    status: "vollständiger Datensatz",
    empty: "Katalogeintrag noch offen",
    share: "Geteilter Plan",
    attendance: "Dabei",
    declined: "Nicht dabei",
    sharedDates: "10. Juni 2027 – 12. Juni 2027",
    country: "Festivals: Deutschland",
    month: "Festivals im Juni",
  },
  ru: {
    archive: "Архивные и будущие выпуски",
    future: "Будущие выпуски",
    edition: "Выпуски фестивалей 2027 года",
    detail: "Лайнап 2027",
    status: "полная запись",
    empty: "Запись каталога уточняется",
    share: "Общий план",
    attendance: "Пойду",
    declined: "Не пойду",
    sharedDates: "10 июн. 2027 г. – 12 июн. 2027 г.",
    country: "Фестивали в стране: Германия",
    month: "Фестивали в июне",
  },
};

for (const language of ["de", "ru"] as const) {
  test("public archive, edition, share, country and month pages render in " + language, () => {
    const t = expected[language];
    const archive = render(
      language,
      <ArchiveContent archived={[archived]} future={[tracking]} years={[2028, 2027, 2026]} />,
    );
    assert.ok(archive.includes(t.archive) && archive.includes(t.future));
    assert.ok(
      !archive.includes("Archived and future records") && !archive.includes("Open edition"),
    );
    assert.match(archive, /href="\/editions\/2027\/?"/);

    const year = render(
      language,
      <EditionYearContent year={2027} items={[current]} years={[2028, 2027, 2026]} hasArchive />,
    );
    assert.ok(year.includes(t.edition) && !year.includes("provenance-aware"));
    const detail = render(language, <FestivalEditionContent item={current} />);
    assert.ok(detail.includes(t.detail) && detail.includes(t.status));
    assert.ok(!detail.includes("2027 lineup") && !detail.includes("complete record"));
    const unannounced = render(language, <FestivalEditionContent item={tracking} />);
    assert.ok(unannounced.includes(t.empty));
    assert.ok(!unannounced.includes("Catalogue record pending"));

    const share = render(
      language,
      <SharedPlanContent
        attendance={{ "synthetic-fest": "going", "other-fest": "unknown", "paused-fest": "maybe" }}
        seasonAttendance={{ "2028:synthetic-fest": "not-going" }}
        festivals={[
          current,
          { slug: current.slug, name: current.name, editionYear: 2028 },
          { slug: "other-fest", name: "Other Fest" },
          paused,
        ]}
        updatedAt="2026-01-01T12:00:00Z"
      />,
    );
    assert.ok(share.includes(t.share) && share.includes(t.attendance));
    assert.match(
      share,
      /<a [^>]*href="\/festivals\/synthetic-fest\/2027\/"[^>]*>Synthetic Fest 2027<\/a>/,
    );
    assert.ok(share.includes(`${t.attendance} · ${t.sharedDates} · Sample City</li>`));
    assert.match(
      share,
      new RegExp(`/2028/"[^>]*>Synthetic Fest 2028</a></strong> — ${t.declined} · `),
    );
    assert.ok(share.includes("<strong>Other Fest</strong>") && !share.includes("other-fest"));
    assert.ok(share.includes(` · ${translate(language, "editionHiatus")} · Pause City</li>`));
    assert.ok(!share.includes("Shared plan") && !share.includes("Last updated"));
    const country = render(
      language,
      <CountryContent countryCode="DE" country="Germany" festivals={[festival]} />,
    );
    assert.ok(country.includes(t.country), country.slice(0, 300));
    const month = render(language, <MonthContent month="06" festivals={[festival]} />);
    assert.ok(month.includes(t.month), month.slice(0, 300));
    assert.ok(!month.includes("Festivals in June"));
  });
}

test("the heading of a country page fits names that need an article after a preposition", () => {
  for (const [language, code, name] of [
    ["en", "NL", "Netherlands"],
    ["en", "CH", "Switzerland"],
    ["en", "GB", "United Kingdom"],
    ["de", "NL", "Niederlande"],
    ["de", "CH", "Schweiz"],
    ["de", "GB", "Vereinigtes Königreich"],
  ] as const) {
    const page = render(
      language,
      <CountryContent countryCode={code} country="" festivals={[festival]} />,
    );
    assert.equal(page.match(/<h1>(.*?)<\/h1>/)?.[1], `Festivals: ${name}`);
  }
});

for (const language of ["en", "de", "ru"] as const) {
  test("the edition back link preserves its season and selected language: " + language, () => {
    for (const item of [archived, current, tracking]) {
      const detail = render(language, <FestivalEditionContent item={item} />);
      assert.match(detail, new RegExp(`class="back" href="/editions/${item.editionYear}/?"`));
    }
  });
}

const venue = {
  name: "Sample Grounds",
  source: festival.officialUrl,
  checkedOn: "2026-01-01",
  latitude: 50,
  longitude: 10,
};
const pausedEdition = { ...current, ...paused, venue };
const editionPlace = {
  en: { country: "Germany", main: "Open main festival page →", report: "Report a correction" },
  de: {
    country: "Deutschland",
    main: "Hauptseite des Festivals öffnen →",
    report: "Korrektur melden",
  },
  ru: {
    country: "Германия",
    main: "Открыть основную страницу фестиваля →",
    report: "Сообщить об ошибке",
  },
};

for (const [language, t] of Object.entries(editionPlace) as [Language, typeof editionPlace.en][]) {
  const edition = (item: typeof current, hasCurrentEdition = false) =>
    render(language, <FestivalEditionContent item={item} hasCurrentEdition={hasCurrentEdition} />);
  const place = (item: typeof current) =>
    edition(item).match(/<div class="festivalFacts">.*?<p>(.*?)<\/p>/)?.[1];

  test("every edition page names its place without an empty separator: " + language, () => {
    const city = `Sample City, ${t.country}`;
    for (const item of [archived, current, tracking]) {
      assert.equal(place(item), city);
      assert.equal(place({ ...item, venue }), `${venue.name}, ${city}`);
      assert.equal(place({ ...item, city: undefined }), t.country);
    }
    assert.equal(place(pausedEdition), `Pause City, ${t.country}`);
    assert.ok(!edition(pausedEdition).includes(venue.name));
  });

  test("every edition page leads to the main page and the correction form: " + language, () => {
    const mainPage = new RegExp(`<a [^>]*href="/festivals/synthetic-fest/?"[^>]*>${t.main}</a>`);
    for (const item of [archived, current, tracking]) {
      assert.match(edition(item, true), mainPage);
      assert.doesNotMatch(edition(item), mainPage);
      assert.ok(edition(item).includes(`<summary class="correctionReportSummary">${t.report}<`));
    }
  });
}

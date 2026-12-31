import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminFestivalSearch } from "../components/AdminFestivalSearch";
import { FestivalSuggestion } from "../components/FestivalSuggestion";
import { LanguageProvider, type Language } from "../components/LanguageProvider";
import { SubmissionNewFestival } from "../components/SubmissionNewFestival";
import { festivalSuggestion } from "../lib/festival-suggestions/suggestion";

const site = "https://sample-fest.example.test/";
const suggestion = festivalSuggestion.parse({
  festival: {
    slug: "sample-fest",
    name: "Sample Fest",
    aliases: ["Sample Open Air"],
    countryCode: "DE",
    officialUrl: site,
  },
  countryCodes: ["DE"],
  editionYear: 2031,
  edition: {
    url: `${site}news/`,
    startDate: "2031-07-08",
    endDate: "2031-07-10",
    excerpt: "Sample Fest 8-10 July 2031",
  },
  genres: ["metal", "hardcore"],
  size: { visitors: 12_000, year: 2030 },
  sourceUrl: "https://www.wikidata.org/wiki/Q1",
});
const counts = {
  new: 1,
  known: 2,
  rejected: 3,
  waiting: 4,
  deferred: 5,
  ended: 6,
  belowThreshold: 7,
  noOfficialSite: 8,
  silent: 9,
  unreadable: 10,
};
const copy = {
  en: {
    facts: ["Other names: Sample Open Air", "Country: Germany", "Genre: metal · hardcore"],
    countries: "Country: Hungary · Poland",
    size: ["Visitors in 2030: 12,000", "Visitors, year unknown: 12,000", "Size unknown"],
    edition: ["Jul 8, 2031 – Jul 10, 2031", "The page names 2031."],
    rejectHint: "A rejected festival is not suggested again.",
    search: ["Last search for missing festivals: January 3, 2031", "Rejected before: 3"],
  },
  de: {
    facts: ["Weitere Namen: Sample Open Air", "Land: Deutschland", "Genre: metal · hardcore"],
    countries: "Land: Ungarn · Polen",
    size: ["Besucher im Jahr 2030: 12.000", "Besucher, Jahr unbekannt: 12.000", "Größe unbekannt"],
    edition: ["8. Juli 2031 – 10. Juli 2031", "Die Seite nennt 2031."],
    rejectHint: "Ein abgelehntes Festival wird nicht wieder vorgeschlagen.",
    search: ["Letzte Suche nach fehlenden Festivals: 3. Januar 2031", "Früher abgelehnt: 3"],
  },
  ru: {
    facts: ["Другие названия: Sample Open Air", "Страна: Германия", "Жанр: metal · hardcore"],
    countries: "Страна: Венгрия · Польша",
    size: [
      "Посетителей в 2030 году: 12 000",
      "Посетителей, год неизвестен: 12 000",
      "Размер неизвестен",
    ],
    edition: ["8 июл. 2031 г. – 10 июл. 2031 г.", "На странице указан 2031 год."],
    rejectHint: "Отклонённый фестиваль больше не будет предложен.",
    search: ["Последний поиск новых фестивалей: 3 января 2031 г.", "Отклонены ранее: 3"],
  },
};

const render = (language: Language, content: React.ReactNode) =>
  renderToStaticMarkup(
    <LanguageProvider initialLanguage={language}>{content}</LanguageProvider>,
  ).replaceAll("\u00a0", " ");
const link = (url: string, text = url) =>
  `<a href="${url}" rel="noreferrer" target="_blank">${text}</a>`;

for (const language of ["en", "de", "ru"] as const) {
  const { facts, countries, size, edition, rejectHint, search } = copy[language];
  const card = (change = {}, pending = true) =>
    render(
      language,
      <FestivalSuggestion suggestion={{ ...suggestion, ...change }} pending={pending} />,
    );

  test(`the ${language} review shows why a festival was suggested`, () => {
    const html = card();
    for (const part of [
      ...facts,
      size[0],
      link(suggestion.sourceUrl),
      link(suggestion.edition.url, edition[0]),
      suggestion.edition.excerpt!,
      rejectHint,
    ])
      assert.ok(html.includes(part), `${part}\n${html}`);
    assert.ok(!card({}, false).includes(rejectHint));

    assert.ok(card({ countryCodes: ["HU", "PL"] }).includes(countries));
    assert.ok(card({ size: { visitors: 12_000 } }).includes(size[1]));
    const { url } = suggestion.edition;
    const unknown = card({ size: null, edition: { url } });
    for (const part of [size[2], link(url, edition[1])]) assert.ok(unknown.includes(part), part);
  });

  test(`the ${language} console shows every count of the last search`, () => {
    const finishedAt = "2031-01-03T23:30:00.000Z";
    const html = render(language, <AdminFestivalSearch search={{ finishedAt, counts }} />);
    for (const part of search) assert.ok(html.includes(part), `${part}\n${html}`);
    const numbers = Array.from(html.matchAll(/: (\d+)<\/li>/g), ([, number]) => Number(number));
    assert.deepEqual(numbers, Object.values(counts));
  });
}

test("the form for a new festival starts with the suggestion until a draft is stored", () => {
  const form = (props: Partial<Parameters<typeof SubmissionNewFestival>[0]>) => {
    const ignore = () => {};
    const html = render(
      "en",
      <SubmissionNewFestival
        reference="reference"
        year={2031}
        onDraft={ignore}
        onLink={ignore}
        {...props}
      />,
    );
    const inputs = html.matchAll(/<input[^>]* name="(\w+)"[^>]*? value="([^"]*)"/g);
    const excerpt = /<textarea[^>]*>([^<]*)</.exec(html)?.[1];
    return { ...Object.fromEntries(Array.from(inputs, (input) => input.slice(1))), excerpt };
  };
  const { aliases: _aliases, ...identity } = suggestion.festival;
  const { url: evidenceUrl, excerpt } = suggestion.edition;
  assert.deepEqual(form({ suggestion }), { ...identity, evidenceUrl, excerpt });
  const corrected = { name: "Reviewed Fest", countryCode: "AT", excerpt: "Reviewed text" };
  const reviewed = { ...identity, evidenceUrl, ...corrected };
  const draft = { id: "draft", checkedAt: "2031-01-01T00:00:00.000Z", ...reviewed };
  assert.deepEqual(form({ suggestion, draft }), reviewed);
});

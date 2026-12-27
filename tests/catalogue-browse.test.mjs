import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CatalogueBrowse } from "../components/CatalogueBrowse.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { ArtistDirectory } from "../components/ArtistDirectory.tsx";
import {
  artistDirectory,
  artistDirectoryPath,
  artistsPerPage,
  catalogueBrowse,
} from "../lib/catalog/browse.ts";

test("browse lists only recorded countries, overlapping months and edition years", () => {
  const festivals = [
    { countryCode: "DE", startDate: "2027-06-30", endDate: "2027-07-02" },
    { countryCode: "DE", startDate: "2027-06-15" },
    { countryCode: "CZ" },
  ];
  const editions = [
    { editionYear: 2027, recordState: "current" },
    { editionYear: 2027, recordState: "current" },
  ];
  assert.deepEqual(catalogueBrowse(festivals, editions), {
    countries: [
      { code: "DE", count: 2 },
      { code: "CZ", count: 1 },
    ],
    months: [
      { month: 6, count: 2 },
      { month: 7, count: 1 },
    ],
    years: [2027],
    hasArchive: false,
  });
  const archive = { editionYear: 2025, recordState: "archived" };
  const future = { editionYear: 2029, recordState: "tracking", provenance: [] };
  const unverified = catalogueBrowse(festivals, [...editions, archive, future]);
  assert.equal(unverified.hasArchive, false);
  assert.deepEqual(unverified.years, [2027]);

  const complete = catalogueBrowse(festivals, [
    ...editions,
    { ...archive, snapshotAt: "2025-10-01T00:00:00Z" },
    { ...future, provenance: [{ field: "edition" }] },
  ]);
  assert.equal(complete.hasArchive, true);
  assert.deepEqual(complete.years, [2029, 2027, 2025]);
});

for (const language of ["en", "de", "ru"]) {
  test(`browse links to the recorded seasons in ${language}`, () => {
    const data = {
      countries: [],
      months: [],
      years: [2028, 2027, 2026],
      hasArchive: true,
    };
    const html = renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: language }, h(CatalogueBrowse, { data })),
    );
    const links = [...html.matchAll(/href="([^"]+)"[^>]*>([0-9]{4})<\/a>/g)];
    assert.deepEqual(
      links.map(([, url]) => url.replace(/\/$/, "")),
      data.years.map((year) => `/editions/${year}`),
    );
    assert.match(html, /href="\/archive\/?"/);
  });
}

const act = (name, slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), aliases = []) => ({
  slug,
  name,
  aliases,
  internalEvidence: "not public",
});

test("the artist directory sorts every name into a letter and counts current festivals", () => {
  const artists = [
    act("Ørsted"),
    act("1349"),
    act("Ärzte"),
    act("Абракадабра", "abra"),
    act("Opeth"),
  ];
  const all = artistDirectory(artists, { one: ["opeth"], two: ["opeth", "1349"] }, {}, "en");
  assert.deepEqual(all.letters, ["a", "o", "other"]);
  assert.equal(all.total, 5);
  assert.deepEqual(
    all.artists.find(({ slug }) => slug === "opeth"),
    {
      name: "Opeth",
      slug: "opeth",
      festivals: 2,
    },
  );
  const names = (letter) =>
    artistDirectory(artists, {}, { letter }, "en").artists.map(({ name }) => name);
  assert.deepEqual(names("o"), ["Opeth", "Ørsted"]);
  assert.deepEqual(names("other"), ["1349", "Абракадабра"]);
  assert.equal(names("x").length, 5, "an unknown letter shows all artists");
});

test("the artist directory has pages, and a number outside them shows the nearest page", () => {
  const artists = Array.from({ length: artistsPerPage + 1 }, (_, index) =>
    act(`Band ${String(index).padStart(3, "0")}`),
  );
  const page = (number) => artistDirectory(artists, {}, { page: number }, "en");
  assert.equal(page(1).artists.length, artistsPerPage);
  assert.deepEqual(
    page(2).artists.map(({ name }) => name),
    [`Band ${String(artistsPerPage).padStart(3, "0")}`],
  );
  assert.equal(page(99).page, 2);
  assert.equal(artistDirectory([], {}, { page: 3 }, "en").pages, 1);
  assert.equal(artistDirectoryPath({ letter: "b", page: 1 }), "/artists/?letter=b");
  assert.equal(artistDirectoryPath({ query: "a&b", page: 2 }), "/artists/?q=a%26b&page=2");
  assert.equal(artistDirectoryPath({}), "/artists/");
});

for (const [language, previous, next] of [
  ["en", "Previous", "Next"],
  ["de", "Zurück", "Weiter"],
  ["ru", "Назад", "Далее"],
])
  test(`the pages of the artist directory keep the chosen letter in ${language}`, () => {
    const artists = Array.from({ length: artistsPerPage * 3 }, (_, index) => act(`Band ${index}`));
    const data = artistDirectory(artists, {}, { letter: "b", page: 2 }, language);
    const html = renderToStaticMarkup(
      h(LanguageProvider, { initialLanguage: language }, h(ArtistDirectory, { data })),
    );
    assert.match(html, new RegExp(`href="/artists/?\\?letter=b"[^>]*>${previous}<`));
    assert.match(html, new RegExp(`href="/artists/?\\?letter=b&amp;page=3"[^>]*>${next}<`));
    assert.match(html, /aria-current="page"[^>]*>B</);
  });

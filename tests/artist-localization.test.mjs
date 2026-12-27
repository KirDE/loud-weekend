import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { artistMetadata } from "../lib/artist-page.ts";
import { festival } from "./support/catalog.ts";

const provider = await readFile(
  new URL("../components/LanguageProvider.tsx", import.meta.url),
  "utf8",
);
const artistDetail = await readFile(
  new URL("../components/ArtistDetail.tsx", import.meta.url),
  "utf8",
);
const artistRoute = await readFile(
  new URL("../app/artists/[slug]/page.tsx", import.meta.url),
  "utf8",
);

const expected = {
  en: [
    "Also known as",
    "Profile",
    "Origin",
    "Genres",
    "Top tracks",
    "Sources and canonical identities",
    "checked",
    "Recent setlists",
    "View setlist",
    "Profile compared with MusicBrainz every",
  ],
  de: [
    "Auch bekannt als",
    "Profil",
    "Herkunft",
    "Genres",
    "Top-Titel",
    "Quellen und kanonische Identitäten",
    "geprüft",
    "Aktuelle Setlists",
    "Setlist ansehen",
    "mit MusicBrainz abgeglichen",
  ],
  ru: [
    "Также известен как",
    "Профиль",
    "Происхождение",
    "Жанры",
    "Популярные треки",
    "Источники и канонические идентификаторы",
    "проверено",
    "Недавние сетлисты",
    "Открыть сетлист",
    "Профиль сверяется с MusicBrainz каждые",
  ],
};

test("artist enrichment labels are complete when switching every supported language", () => {
  for (const [language, labels] of Object.entries(expected)) {
    const languageBlock = provider
      .slice(provider.indexOf("const translations ="))
      .match(new RegExp(`\\n  ${language}: \\{([\\s\\S]*?)\\n  \\},`));
    assert.ok(languageBlock, `${language} translation catalog is present`);
    for (const label of labels)
      assert.match(languageBlock[1], new RegExp(label), `${language} includes ${label}`);
  }
});

test("artist pages have one address for every language and are rendered for each request", () => {
  assert.doesNotMatch(provider, /window\.location\.(assign|replace)/);
  assert.match(artistRoute, /export const dynamic = "force-dynamic"/);
  assert.match(artistRoute, /export const dynamicParams = true/);
  assert.doesNotMatch(artistRoute, /generateStaticParams/);
  const artist = { name: "Example", slug: "example" };
  for (const lang of Object.keys(expected)) {
    const { alternates } = artistMetadata(artist, [], lang);
    assert.deepEqual(alternates, { canonical: "/artists/example/" });
  }
  assert.match(artistDetail, /href="\/"/);
  assert.match(artistDetail, /href=\{`\/festivals\/\$\{festival\.slug\}/);
});

test("artist metadata identifies the actual published editions without inferring missing years", () => {
  const artist = { name: "Example", slug: "example" };
  const appearances = [
    { ...festival, startDate: undefined },
    { ...festival, editionYear: 2028, startDate: undefined },
    { ...festival, name: "Another Fest", editionYear: undefined },
  ];
  for (const language of Object.keys(expected)) {
    const { description } = artistMetadata(artist, appearances, language);
    assert.match(description, /Synthetic Fest 2027/);
    assert.match(description, /Synthetic Fest 2028/);
    assert.match(description, /Another Fest/);
    assert.doesNotMatch(description, /Another Fest \d{4}/);
  }
});

test("artist metadata names the next festivals with place and dates, and the genres", () => {
  const artist = { name: "Example", slug: "example", genres: ["Doom", "Sludge", "Drone", "Folk"] };
  const appearances = [
    { ...festival, name: "Undated Fest", startDate: undefined, endDate: undefined, city: "" },
    { ...festival, name: "Later Fest", startDate: "2027-07-01", endDate: "2027-07-01" },
    festival,
    { ...festival, name: "Lost Fest", cancelled: true },
  ];
  const { title, description } = artistMetadata(artist, appearances, "en");
  assert.equal(title, "Example: festival appearances 2027");
  assert.equal(
    description.replace(/[\u2009\u202f]/g, " "),
    "Example · Announced festival appearances: Synthetic Fest (Sample City, Jun 10 – 12, 2027), " +
      "Later Fest (Sample City, Jul 1, 2027), and Undated Fest 2027 · Doom, Sludge, Drone.",
  );
  const seasons = [festival, { ...festival, editionYear: 2028 }];
  assert.equal(artistMetadata(artist, seasons, "de").title, "Example: Festivalauftritte");
  const unknown = artistMetadata({ name: "Example", slug: "example" }, [], "ru");
  assert.equal(unknown.title, "Example");
  assert.equal(unknown.description, "Example · Узнайте об артисте на Loud Weekend.");
});

test("artist enrichment UI renders all labels through LanguageProvider", () => {
  for (const key of [
    "alsoKnownAs",
    "profile",
    "origin",
    "genres",
    "topTracks",
    "sourcesAndIdentities",
    "checked",
    "recentSetlists",
    "viewSetlist",
    "freshnessProfile",
  ]) {
    assert.match(artistDetail, new RegExp(`t\\("${key}"[),]`));
  }
  for (const englishOnly of expected.en)
    assert.ok(
      !artistDetail.includes(`>${englishOnly}<`),
      `${englishOnly} is not hard-coded as visible text`,
    );
});

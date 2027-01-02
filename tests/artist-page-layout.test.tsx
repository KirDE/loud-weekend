import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail";
import { LanguageProvider, type Language } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import type { ArtistProfile } from "../lib/domain/artist";
import type { Festival } from "../lib/domain/festival";
import { artist as fixture, festival } from "./support/catalog";

const checkedAt = "2026-12-23T10:00:00.000Z";
const spotifyId = "1234567890123456789012";
const spotifyUrl = `https://open.spotify.com/artist/${spotifyId}`;
const minimal: ArtistProfile = { ...fixture, biography: undefined, recentSetlists: [] };
const link = { label: "Social profile", source: "musicbrainz", verified: true } as const;
const full: ArtistProfile = {
  ...fixture,
  name: "blink-Fixture",
  aliases: ["Stage Name"],
  origin: "Norway",
  genres: ["Doom"],
  biography: undefined,
  identities: { spotify: spotifyId },
  identityState: "linked",
  links: [
    { ...link, label: "Spotify", source: "spotify", url: spotifyUrl },
    { ...link, url: "https://www.instagram.com/fixture/" },
  ],
  spotifyStats: {
    popularity: 20,
    followers: 70153,
    checkedAt,
    artistId: spotifyId,
    sourceUrl: `https://api.spotify.com/v1/artists/${spotifyId}`,
  },
  topTracks: ["Anthem"],
  media: {
    picture: {
      url: "/api/artist-pictures/fixture.webp",
      width: 640,
      height: 427,
      author: "Jane Example",
      license: "CC BY-SA 4.0",
      licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Fixture.jpg",
    },
    texts: {
      en: { text: "A synthetic act.", title: "Act", sourceUrl: "https://en.wikipedia.org/" },
    },
  },
  repertoire: {
    spotify: {
      checkedAt,
      songs: [{ title: "Anthem", trackId: "a".repeat(22), reason: "top_track" }],
    },
  },
  liveSets: {
    checkedAt,
    shows: fixture.recentSetlists,
    mostPlayed: {
      from: "2026-11-02",
      to: "2026-12-18",
      shows: 8,
      songs: [{ name: "Hit", shows: 7 }],
    },
  },
};
const past = { ...festival, editionYear: 2026, startDate: "2026-06-10", endDate: "2026-06-12" };

const render = (
  language: Language,
  artist: ArtistProfile,
  appearances: Festival[],
  pastAppearances: Festival[] = [],
) =>
  load(
    renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>
          <ArtistDetail
            artist={artist}
            legacySlugs={{}}
            appearances={appearances}
            pastAppearances={pastAppearances}
          />
        </LocalPlannerProvider>
      </LanguageProvider>,
    ),
  );
type Page = ReturnType<typeof render>;
const texts = ($: Page, selector: string) =>
  $(selector)
    .toArray()
    .map((element) => $(element).text().trim());

const copy = {
  en: {
    unknown: /unknown|not verified|no verified/i,
    row: [
      "Jun 10 – 12 Thu–Sat · 2027",
      "Synthetic Fest",
      "Sample City, Germany",
      "Few tickets left",
    ],
    minimal: ["2027 appearances"],
    full: [
      "2027 appearances",
      "Past appearances",
      "Profile",
      "Listen to this artist",
      "Top tracks",
      "Most played live recently",
      "Recent setlists",
      "Official links",
    ],
    credit: "Photo: Jane Example, CC BY-SA 4.0, Wikimedia Commons, resized",
    listen: "Listen on Spotify ↗",
    none: "No upcoming festival is listed for this artist.",
  },
  de: {
    unknown: /unbekannt|nicht bestätigt|noch keine/i,
    row: [
      "10.–12. Juni Do–Sa · 2027",
      "Synthetic Fest",
      "Sample City, Deutschland",
      "Nur noch wenige Tickets",
    ],
    minimal: ["Auftritte 2027"],
    full: [
      "Auftritte 2027",
      "Frühere Auftritte",
      "Profil",
      "Musik zum Reinhören",
      "Top-Titel",
      "Zuletzt am häufigsten live gespielt",
      "Aktuelle Setlists",
      "Offizielle Links",
    ],
    credit: "Foto: Jane Example, CC BY-SA 4.0, Wikimedia Commons, verkleinert",
    listen: "Auf Spotify anhören ↗",
    none: "Für diesen Act ist kein kommendes Festival gelistet.",
  },
  ru: {
    unknown: /неизвестн|не подтвержд|пока нет/i,
    row: [
      "10–12 июн. чт–сб · 2027",
      "Synthetic Fest",
      "Sample City, Германия",
      "Осталось мало билетов",
    ],
    minimal: ["Выступления в 2027 году"],
    full: [
      "Выступления в 2027 году",
      "Прошедшие выступления",
      "Профиль",
      "Послушать артиста",
      "Популярные треки",
      "Чаще всего играют на последних концертах",
      "Недавние сетлисты",
      "Официальные ссылки",
    ],
    credit: "Фото: Jane Example, CC BY-SA 4.0, Wikimedia Commons, уменьшено",
    listen: "Слушать в Spotify ↗",
    none: "Предстоящих фестивалей этого артиста в каталоге нет.",
  },
};

for (const language of ["en", "de", "ru"] as const) {
  const t = copy[language];

  test(`an artist with one festival and nothing else has a complete page in ${language}`, () => {
    const $ = render(language, minimal, [{ ...festival, ticketStatus: "low" }]);
    assert.ok(
      $("header").next().is(".appearances"),
      "the festivals follow the name and the actions",
    );
    assert.deepEqual(texts($, ".appearances li a > *"), t.row);
    assert.deepEqual(texts($, "h2"), t.minimal);
    assert.doesNotMatch($.text(), t.unknown);
    // The link back, the name and the actions: nothing stands in for the missing picture.
    assert.equal($("header").children().length, 3);
    assert.equal($(".pageActions a, .festivalLayout section").length, 0);
    // Saving is the main action. Without a Spotify profile there is nothing to listen to.
    assert.equal($(".pageActions .primaryButton").length, 1);
    assert.ok($(".pageActions > .primaryButton:first-child").is(".favoriteButton"));
  });

  test(`a full artist page has its sections in order in ${language}`, () => {
    const $ = render(language, full, [festival], [past]);
    assert.deepEqual(texts($, "h2"), t.full);
    assert.equal($("h1").text(), full.name);
    assert.deepEqual(texts($, "header figcaption"), [t.credit]);
    assert.deepEqual(
      $("header figcaption a")
        .toArray()
        .map((source) => $(source).attr("href")),
      [full.media!.picture!.licenseUrl, full.media!.picture!.sourceUrl],
    );
    assert.equal($(".pageActions a").attr("href"), spotifyUrl);
    assert.ok($(".pageActions a").text().endsWith(t.listen));
    // The listen button takes the place of this link.
    assert.deepEqual(texts($, ".festivalLayout .festivalLinks a"), ["Instagram ↗"]);
    assert.match($("#profile-heading").parent().text().replace(/\s/g, ""), /70[.,]?153/);
    assert.equal($("#profile-heading ~ p time").attr("datetime"), checkedAt);
  });

  test(`values that are not known leave no trace in ${language}`, () => {
    const spotifyStats = { ...full.spotifyStats!, followers: null };
    const undated = { ...past, slug: "undated", startDate: undefined, endDate: undefined };
    const $ = render(language, { ...full, spotifyStats }, [], [undated]);
    assert.equal($("#profile-heading ~ p time").length, 0);
    assert.deepEqual(texts($, ".appearances > p:not(:has(a))"), [t.none]);
    assert.deepEqual(texts($, ".appearances li a > *").filter(Boolean), [
      "Synthetic Fest 2026",
      t.row[2],
    ]);
    assert.doesNotMatch($(".festivalHeader, .appearances").text(), t.unknown);
  });
}

test("a row shows the ticket state of its festival and never an unverified one", () => {
  const ticketsUrl = "https://festival.example.test/tickets/";
  const ticketOffers = {
    editionYear: 2027,
    sourceUrl: festival.officialUrl,
    observedAt: checkedAt,
    offers: [],
  };
  for (const [facts, shown] of [
    [{ ticketStatus: "available", ticketsUrl }, ["Tickets available"]],
    // Without an address for the tickets nobody can check the sale.
    [{ ticketStatus: "available" }, []],
    [{ ticketStatus: "sold_out" }, ["Festival pass sold out"]],
    [{ ticketStatus: "unknown", ticketOffers }, ["Availability differs by ticket"]],
    [{ ticketStatus: "unknown" }, []],
  ] as const) {
    const $ = render("en", minimal, [{ ...festival, ...facts }]);
    assert.deepEqual(texts($, ".appearances li b"), shown);
    assert.equal($(`a[href="${ticketsUrl}"]`).length, 0, "the row leads to the festival");
  }
});

test("only a verified Spotify profile has a listen button", () => {
  const links = full.links.map((item) => ({ ...item, verified: false }));
  const $ = render("en", { ...full, links }, [festival]);
  assert.equal($(".pageActions a").length, 0);
  assert.equal($(".festivalLinks").length, 0);
});

import assert from "node:assert/strict";
import test from "node:test";
import { resolveTitle } from "next/dist/lib/metadata/resolvers/resolve-title";
import { renderToStaticMarkup } from "react-dom/server";
import { publicFestivalVenue } from "../lib/catalog/festival-venues";
import { festivalMusicEvent } from "../lib/seo";
import { StageTimetable } from "../components/StageTimetable";
import { ArtistDetail } from "../components/ArtistDetail";
import { artist } from "./support/catalog";
import { FestivalExplorer } from "../components/FestivalExplorer";
import { FestivalDetail } from "../components/FestivalDetail";
import { HomeContent } from "../components/HomeContent";
import { LanguageProvider, translate, type Language } from "../components/LanguageProvider";
import { LocalPlannerProvider } from "../components/LocalPlanner";
import { festival } from "./support/catalog";
import { hasAvailableTickets } from "../lib/tickets";
import { announcedActs, leadingNames } from "../lib/festival-count";
import { homeMetadata } from "../lib/home-metadata";

const similar = { ...festival, slug: "similar-fest", name: "Similar Fest" };

for (const language of ["en", "de", "ru"] as const) {
  test(`event markup and visible location use the same verified edition venue in ${language}`, () => {
    const evidence = {
      editionId: "sample-edition",
      editionYear: 2027,
      countryCode: festival.countryCode,
      city: festival.city!,
      organizerHost: "festival.example.test",
      name: "Fixture Venue",
      sourceUrl: "https://festival.example.test/venue",
      checkedOn: new Date("2026-11-23"),
      latitude: 50,
      longitude: 10,
    };
    const render = (item: typeof festival) =>
      renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );

    const item = {
      ...festival,
      coordinates: { latitude: 51, longitude: 11 },
      venue: publicFestivalVenue(evidence, festival),
    };
    const event = festivalMusicEvent(item, language);
    assert.equal(event?.location.name, evidence.name);
    assert.deepEqual(event?.location.geo, {
      "@type": "GeoCoordinates",
      latitude: evidence.latitude,
      longitude: evidence.longitude,
    });
    assert.equal(
      festivalMusicEvent(item, language)?.location.address.addressLocality,
      festival.city,
    );
    const country = new Intl.DisplayNames([language], { type: "region" }).of("DE");
    assert.ok(render(item).includes(`<p>Fixture Venue, Sample City, ${country}</p>`));

    for (const rejected of [
      { ...evidence, editionYear: 2026 },
      { ...evidence, city: "Another City" },
      { ...evidence, sourceUrl: "https://other.example.test/venue" },
    ]) {
      const fallback = { ...item, venue: publicFestivalVenue(rejected, festival) };
      const location = festivalMusicEvent(fallback, language)?.location;
      assert.equal(location?.name, festival.city);
      assert.equal(location?.geo, undefined);
      assert.doesNotMatch(render(fallback), /Fixture Venue/);
    }

    const paused = {
      ...item,
      editionLifecycle: {
        festivalSlug: item.slug,
        editionYear: evidence.editionYear,
        lifecycle: "hiatus" as const,
        announcedReturnYear: null,
        alternativeEvent: null,
        sourceUrl: item.officialUrl,
        observedAt: "2026-11-23T12:00:00.000Z",
        approvedAt: "2026-11-23T13:00:00.000Z",
      },
    };
    assert.equal(festivalMusicEvent(paused, language), null);
    assert.doesNotMatch(render(paused), /Fixture Venue/);
  });

  test(`only a stored set list page has a link in ${language}`, () => {
    const render = (setlistUrl?: string) =>
      renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <FestivalDetail
              item={{ ...festival, setlistUrl }}
              festivals={[festival]}
              artistSlugs={{}}
            />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
    const page = "https://www.setlist.fm/festivals/example-fest-1a2b3c4d.html";
    assert.match(render(page), new RegExp(`<a href="${page}"[^>]*>setlist\\.fm ↗</a>`));
    assert.doesNotMatch(render(), /setlist\.fm/);
  });
}

for (const language of ["en", "de", "ru"] as const) {
  const expected = {
    en: ["2026 lineup", "2027 lineup", "2028 lineup", "Lineup"],
    de: ["Line-up 2026", "Line-up 2027", "Line-up 2028", "Line-up"],
    ru: ["Лайнап 2026", "Лайнап 2027", "Лайнап 2028", "Лайнап"],
  }[language];

  test(`festival lineup heading uses the edition year or no year in ${language}`, () => {
    const cases = [2026, 2027, 2028, undefined].map((editionYear, index) => ({
      editionYear,
      heading: expected[index],
    }));
    for (const { editionYear, heading } of cases) {
      // A date alone does not identify the edition; a festival can span calendar years.
      const item = { ...festival, editionYear, startDate: "2027-12-31", endDate: "2028-01-01" };
      const html = renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
      assert.equal(html.match(/<h2 id="lineup-heading">([^<]+)<\/h2>/)?.[1], heading);
    }
  });
}

for (const language of ["en", "de", "ru"] as const) {
  test(`the festival series links only to its recorded edition in ${language}`, () => {
    const render = (editionYear?: number) => {
      const item = { ...festival, editionYear, startDate: "2028-06-10", endDate: "2028-06-12" };
      return renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
    };
    const href = `href="/festivals/${festival.slug}/2028`;
    const labels = {
      en: "All facts and sources for 2028",
      de: "Alle Angaben und Quellen zu 2028",
      ru: "Все сведения и источники за 2028 год",
    };
    const link = new RegExp(`<a\\b(?=[^>]*${href}/?")[^>]*>${labels[language]}</a>`);
    assert.match(render(2028), link);
    assert.doesNotMatch(render(), new RegExp(`href="/festivals/${festival.slug}/[0-9]{4}/?"`));
  });
}

for (const language of ["en", "de", "ru"] as const) {
  for (const ticketStatus of ["available", "unavailable", "unknown"] as const) {
    test(`ticket page stays linked without changing ${ticketStatus} availability in ${language}`, () => {
      const item = {
        ...festival,
        ticketStatus,
        ticketsUrl: "https://festival.example.test/tickets/",
      };
      const before = structuredClone(item);
      const html = renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
      assert.match(
        html,
        new RegExp(
          `<a href="https://festival.example.test/tickets/"[^>]*data-ticket-status="${ticketStatus}"`,
        ),
      );
      assert.ok(
        html.includes(
          translate(
            language,
            ticketStatus === "available" ? "officialTickets" : "ticketsInfo",
          ).replaceAll("&", "&amp;"),
        ),
      );
      if (ticketStatus !== "available") {
        assert.ok(
          html.includes(
            translate(
              language,
              ticketStatus === "unavailable" ? "ticketsUnavailable" : "ticketsUnknown",
            ),
          ),
        );
        assert.ok(!html.includes(translate(language, "officialTickets")));
      }
      assert.equal(hasAvailableTickets(item), ticketStatus === "available");
      assert.deepEqual(item, before);
    });
  }
}

test("a missing ticket URL leaves the state without a link for every availability", () => {
  for (const ticketStatus of ["available", "unavailable", "unknown"] as const) {
    const item = { ...festival, ticketStatus, ticketsUrl: undefined };
    const html = renderToStaticMarkup(
      <LanguageProvider initialLanguage="en">
        <LocalPlannerProvider>
          <FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />
        </LocalPlannerProvider>
      </LanguageProvider>,
    );
    assert.match(html, /<p data-ticket-status="(?:unknown|unavailable)">/);
    assert.doesNotMatch(html, /<a [^>]*data-ticket-status/);
    assert.equal(hasAvailableTickets(item), false);
    assert.doesNotMatch(html, /href="(?:undefined|#)"/);
  }
});
const expectations: Record<"de" | "ru", string[]> = {
  de: [
    "☆ Speichern",
    "Teilnahme wählen",
    "Dabei",
    "Vielleicht",
    "Nicht dabei",
    "Meinen Plan öffnen →",
    "Teilen",
    "Kalender",
    "Veranstaltungsort und Anreise",
    "Verwandte Festivals",
    "1 gemeinsame Künstler",
  ],
  ru: [
    "☆ Сохранить",
    "Укажите участие",
    "Пойду",
    "Возможно",
    "Не пойду",
    "Открыть мой план →",
    "Поделиться",
    "Календарь",
    "Место проведения и проезд",
    "Связанные фестивали",
    "Общих артистов: 1",
  ],
};

for (const language of ["de", "ru"] as const) {
  test("detail renders all primary actions and trip copy in " + language, () => {
    const html = renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>
          <FestivalDetail
            item={festival}
            festivals={[festival, similar]}
            discoveryLineups={{
              artistSlugsByFestival: {
                [festival.slug]: ["sample-artist"],
                [similar.slug]: ["sample-artist"],
              },
              legacyFavoriteSlugs: {},
            }}
            artistSlugs={{ "Sample Artist": "sample-artist" }}
          />
        </LocalPlannerProvider>
      </LanguageProvider>,
    );
    for (const copy of expectations[language]) assert.ok(html.includes(copy), "Missing " + copy);
    for (const english of [
      "☆ Save",
      "Set attendance",
      "Going",
      "Maybe",
      "Not going",
      "Open my plan",
      "Share",
      "Venue and arrival",
      "On this page",
      "announced act",
      "Related festivals",
      "shared act",
    ]) {
      assert.ok(!html.includes(english), "Unexpected English copy: " + english);
    }
    assert.equal(
      translate(language as Language, "saved"),
      language === "de" ? "★ Gespeichert" : "★ Сохранено",
    );
    assert.ok(html.includes('href="/planner"') || html.includes('href="/planner/"'));
  });
}

const appearanceSeasonCopy = {
  en: {
    heading: "Festival appearances",
    seasonHeading: (year: number) => `${year} appearances`,
  },
  de: {
    heading: "Festivalauftritte",
    seasonHeading: (year: number) => `Auftritte ${year}`,
  },
  ru: {
    heading: "Выступления на фестивалях",
    seasonHeading: (year: number) => `Выступления в ${year} году`,
  },
};

for (const language of ["en", "de", "ru"] as const) {
  const copy = appearanceSeasonCopy[language];
  const render = (appearances: (typeof festival)[]) =>
    renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>
          <ArtistDetail artist={artist} legacySlugs={{}} appearances={appearances} />
        </LocalPlannerProvider>
      </LanguageProvider>,
    );

  test(`artist copy names the verified appearance season in ${language}`, () => {
    for (const year of [2026, 2027, 2028]) {
      // Do not infer the edition from its event date.
      const html = render([{ ...festival, editionYear: year, startDate: "2027-06-01" }]);
      assert.ok(html.includes(`<h2 id="appearances-heading">${copy.seasonHeading(year)}</h2>`));
    }
  });

  test(`artist copy is season-neutral for mixed, unknown and empty appearances in ${language}`, () => {
    const known = { ...festival, editionYear: 2028 };
    const unknown = { ...festival, slug: "unknown", editionYear: undefined };
    const older = { ...festival, slug: "older", editionYear: 2026 };
    for (const appearances of [[known, older], [known, unknown], [unknown], []])
      assert.ok(render(appearances).includes(`<h2 id="appearances-heading">${copy.heading}</h2>`));
  });
}

const checkedAt = "2026-10-10T23:45:00.000Z";
const lastPublishedAt = "2026-10-12T00:05:00.000Z";
const dates = {
  en: ["October 10, 2026", "October 12, 2026"],
  de: ["10. Oktober 2026", "12. Oktober 2026"],
  ru: ["10 октября 2026 г.", "12 октября 2026 г."],
};

for (const language of ["en", "de", "ru"] as const) {
  test(`home and festival distinguish check and publication dates in ${language} (UTC)`, () => {
    const freshness = { checkedAt, lastPublishedAt, sourceCheckStale: true };
    const item = { ...festival, updatedAt: "2026-09-03T00:00:00Z", freshness };
    const wrap = (content: React.ReactNode) =>
      renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>{content}</LocalPlannerProvider>
        </LanguageProvider>,
      );
    const home = wrap(<HomeContent years={[]} festivals={[item]} freshness={freshness} />);
    const detail = wrap(<FestivalDetail item={item} festivals={[item]} artistSlugs={{}} />);
    for (const html of [home, detail]) {
      assert.ok(html.includes(translate(language, "latestSourceCheck")));
      assert.ok(html.includes(translate(language, "latestCatalogPublication")));
      assert.ok(html.includes(`<time dateTime="${checkedAt}">${dates[language][0]}</time>`));
      assert.ok(html.includes(`<time dateTime="${lastPublishedAt}">${dates[language][1]}</time>`));
      assert.doesNotMatch(html, /2026-09-03|Last dataset review/);
    }
    assert.ok(detail.includes(translate(language, "sourceCheckStale")));

    const withoutEvidence = wrap(
      <FestivalDetail item={festival} festivals={[festival]} artistSlugs={{}} />,
    );
    assert.ok(withoutEvidence.includes(translate(language, "sourceCheckUnavailable")));
    assert.doesNotMatch(withoutEvidence, /<time /);
    assert.ok(
      wrap(<HomeContent years={[]} festivals={[festival]} freshness={{}} />).includes(
        translate(language, "sourceCheckUnavailable"),
      ),
    );
    assert.ok(
      !wrap(<FestivalExplorer festivals={[item]} />).includes(
        translate(language, "latestSourceCheck"),
      ),
    );
  });
}

for (const language of ["en", "de", "ru"] as const) {
  test(`artist appearances follow festival dates, not import order, in ${language}`, () => {
    const appearances = [
      { ...festival, slug: "unknown", editionYear: undefined, startDate: undefined },
      {
        ...festival,
        slug: "late",
        editionYear: 2028,
        startDate: "2028-08-01",
        updatedAt: "2026-01-01",
      },
      { ...festival, slug: "early-b", startDate: "2027-06-01", updatedAt: "2026-11-07" },
      { ...festival, slug: "early-a", startDate: "2027-06-01", updatedAt: "2026-11-06" },
    ];
    const before = structuredClone(appearances);
    const html = renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <LocalPlannerProvider>
          <ArtistDetail artist={artist} legacySlugs={{}} appearances={appearances} />
        </LocalPlannerProvider>
      </LanguageProvider>,
    );
    assert.deepEqual(
      [...html.matchAll(/href="\/festivals\/([^"\s]+)"/g)].map((match) =>
        match[1].replace(/\/$/, ""),
      ),
      ["early-a/2027", "early-b/2027", "late/2028", "unknown"],
    );
    assert.match(html, /<strong>Synthetic Fest 2028<\/strong>/);
    assert.match(html, /<strong>Synthetic Fest<\/strong>/);
    assert.doesNotMatch(html, /Synthetic Fest undefined/);
    assert.deepEqual(appearances, before);
  });
}

for (const [language, labels] of Object.entries({
  en: ["Artists reported", "Verified coverage unavailable", "Partial coverage"],
  de: [
    "Erfasste Künstler",
    "Vollständigkeit nicht bestätigt",
    "Nicht alle berücksichtigten Künstler enthalten",
  ],
  ru: [
    "Указано артистов",
    "Полнота плейлиста не подтверждена",
    "Треки найдены не для всех учтённых артистов",
  ],
} as const)) {
  test(`playlist coverage reports provider-specific stored counts and times in ${language}`, () => {
    const spotifyUrl = "https://open.spotify.com/playlist/1234567890123456789012";
    const youtubeMusicUrl = "https://music.youtube.com/playlist?list=Synthetic01";
    const spotify = { reportedArtists: 110, tracks: 220, recordedAt: "2026-11-20T12:00:00.000Z" };
    const youtubeMusic = { reportedArtists: 8, tracks: 14, recordedAt: "2026-11-18T14:00:00.000Z" };
    const render = (
      coverage?: { spotify?: typeof spotify; youtubeMusic?: typeof youtubeMusic },
      reviewedPlaylistLinks?: (typeof festival)["reviewedPlaylistLinks"],
    ) =>
      renderToStaticMarkup(
        <LanguageProvider initialLanguage={language as Language}>
          <LocalPlannerProvider>
            <FestivalDetail
              item={{ ...festival, reviewedPlaylistLinks }}
              festivals={[festival]}
              artistSlugs={{}}
              playlist={{
                spotifyUrl,
                youtubeMusicUrl,
                artists: 112,
                tracks: 0,
                updatedAt: "2026-11-23",
                coverage,
              }}
            />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
    const partial = { ...youtubeMusic, verified: { matchedArtists: 8, eligibleArtists: 110 } };
    const html = render({ spotify, youtubeMusic });
    const card = (page: string, url: string) =>
      page.split(`<div class="playlistDetails"><a href="${url}"`)[1].split("</div>")[0];
    const spotifyCard = card(html, spotifyUrl);
    const youtubeCard = card(html, youtubeMusicUrl);
    assert.ok(spotifyCard.includes(`${labels[0]}: 110`));
    assert.ok(spotifyCard.includes(spotify.recordedAt));
    assert.ok(spotifyCard.includes(labels[1]), "reported totals do not prove coverage");
    const verifiedCard = card(render({ spotify, youtubeMusic: partial }), youtubeMusicUrl);
    assert.ok(verifiedCard.includes(labels[2]));
    assert.ok(verifiedCard.includes("8/110"));
    assert.ok(!verifiedCard.includes(labels[1]));
    assert.ok(youtubeCard.includes(`${labels[0]}: 8`));
    assert.ok(youtubeCard.includes(youtubeMusic.recordedAt));
    const missingYoutubeCoverage = card(render({ spotify }), youtubeMusicUrl);
    assert.ok(missingYoutubeCoverage.includes(labels[1]));
    assert.doesNotMatch(missingYoutubeCoverage, /110|220|2026-11-20/);
    const reviewedSpotify = "https://open.spotify.com/playlist/Reviewed00000000000001";
    const reviewedYoutube = "https://music.youtube.com/playlist?list=ReviewedSynthetic";
    const mixed = render({ spotify, youtubeMusic }, { spotify: reviewedSpotify });
    assert.ok(card(mixed, reviewedSpotify).includes(labels[1]));
    assert.ok(mixed.includes(youtubeMusic.recordedAt));
    assert.ok(!mixed.includes(spotify.recordedAt));
    const reviewedOnly = render(
      { spotify, youtubeMusic },
      { spotify: spotifyUrl, youtube_music: reviewedYoutube },
    );
    assert.ok(card(reviewedOnly, reviewedYoutube).includes(labels[1]));
    assert.ok(reviewedOnly.includes(spotify.recordedAt));
    assert.ok(!reviewedOnly.includes(youtubeMusic.recordedAt));
    const legacy = render();
    assert.ok(legacy.includes(labels[1]));
    assert.doesNotMatch(legacy, /112|2026-11-23/);
  });
}

for (const language of ["en", "de", "ru"] as const) {
  test(`festival cards and details separate dates from announced acts in ${language}`, () => {
    const announced = {
      ...festival,
      status: "tba" as const,
      startDate: undefined,
      endDate: undefined,
      lineup: Array.from({ length: 47 }, (_, index) => `Other Act ${index + 1}`),
    };
    const noActs = { ...festival, status: "partial" as const, headliners: [], lineup: [] };
    const verified = { ...announced, finalLineup: true as const };
    for (const item of [announced, verified, noActs]) {
      const hasActs = item !== noActs;
      const [card, detail] = [
        <FestivalExplorer key="card" festivals={[item]} />,
        <FestivalDetail key="detail" item={item} festivals={[item]} artistSlugs={{}} />,
      ].map((element) =>
        renderToStaticMarkup(
          <LanguageProvider initialLanguage={language}>
            <LocalPlannerProvider>{element}</LocalPlannerProvider>
          </LanguageProvider>,
        ),
      );
      const badge = translate(
        language,
        item === verified ? "finalLineup" : hasActs ? "actsAnnounced" : "noCurrentActs",
      );
      // Neither has a badge for the usual state. The festival page has one only for the full line-up.
      assert.equal(detail.split(`>${badge}</span>`).length - 1, item === verified ? 1 : 0);
      assert.equal(card.includes(`>${badge}<`), item !== announced);
      assert.equal(card.includes(translate(language, "datesTba")), hasActs);
      if (hasActs) {
        const names = leadingNames(language, [...item.headliners, ...item.lineup]);
        assert.ok(names.includes("45"));
        assert.ok(card.includes(`<p class="artists">${names}`));
        assert.ok(detail.includes(`<span>${announcedActs(language, 48)}</span>`));
      }
    }
  });
}

test("the public timetable distinguishes both occurrences of a repeated local time", () => {
  const shared = {
    date: "2027-10-31",
    start: "02:30",
    stage: "Main stage",
    timeZone: "Europe/Berlin",
    status: "scheduled" as const,
    sourceUrl: "https://festival.example.test/",
    observedAt: "2027-10-01T10:00:00Z",
  };
  const entries = ["+02:00", "+01:00"].map((offset, index) => ({
    ...shared,
    artist: `Fixture ${index + 1}`,
    window: {
      startsAt: `2027-10-31T02:30:00${offset}`,
      endsAt: `2027-10-31T02:50:00${offset}`,
    },
  }));
  const html = renderToStaticMarkup(
    <LanguageProvider initialLanguage="en">
      <StageTimetable entries={entries} />
    </LanguageProvider>,
  );
  for (const offset of ["02:00", "01:00"]) {
    assert.ok(html.includes(`>02:30 GMT+${offset}</time>`));
    assert.ok(html.includes(`>02:50 GMT+${offset}</time>`));
  }
});

for (const [language, day, nextDate] of [
  ["en", "Saturday, June 12", "Sun, Jun 13"],
  ["de", "Samstag, 12. Juni", "So., 13. Juni"],
  ["ru", "суббота, 12 июня", "вс, 13 июн."],
] as const) {
  test(`the public timetable lists a set after midnight under its night in ${language}`, () => {
    const shared = {
      stage: "Main stage",
      timeZone: "Europe/Berlin",
      status: "scheduled" as const,
      sourceUrl: "https://festival.example.test/",
      observedAt: "2027-06-01T10:00:00Z",
    };
    const html = renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <StageTimetable
          entries={[
            { ...shared, artist: "Night Act", date: "2027-06-13", start: "00:30" },
            { ...shared, artist: "Evening Act", date: "2027-06-12", start: "23:00" },
          ]}
        />
      </LanguageProvider>,
    );
    assert.deepEqual(html.match(/<h3>.*?<\/h3>/g), [
      `<h3><time dateTime="2027-06-12">${day}</time></h3>`,
    ]);
    assert.doesNotMatch(html, /<option value="2027-06-13">/);
    assert.ok(html.indexOf("Evening Act") < html.indexOf("Night Act"));
    assert.ok(html.includes(`<time dateTime="2027-06-13T00:30">00:30</time> (${nextDate})</span>`));
    assert.ok(html.includes(`<time dateTime="2027-06-12T23:00">23:00</time></span>`));
  });
}

for (const language of ["en", "de", "ru"] as const) {
  test(`home hero and metadata describe only a shared edition year in ${language}`, () => {
    const season = (editionYear: number | undefined, slug: string) => ({
      ...festival,
      editionYear,
      slug,
    });
    const renderEyebrow = (festivals: (typeof festival)[]) => {
      const html = renderToStaticMarkup(
        <LanguageProvider initialLanguage={language}>
          <LocalPlannerProvider>
            <HomeContent festivals={festivals} years={[2028, 2026]} freshness={{}} />
          </LocalPlannerProvider>
        </LanguageProvider>,
      );
      return html.match(/<section class="hero"><div class="eyebrow">([^<]+)<\/div>/)?.[1];
    };

    for (const year of [2026, 2027, 2028]) {
      const festivals = [season(year, "one"), season(year, "two")];
      const expectedTitle = `Loud Weekend ${year}`;
      assert.match(renderEyebrow(festivals) ?? "", new RegExp(`\\b${year}\\b`));
      const metadata = homeMetadata(language, festivals);
      assert.equal(metadata.title, expectedTitle);
      assert.equal(metadata.openGraph?.title, expectedTitle);
      assert.equal(metadata.twitter?.title, expectedTitle);
      assert.match(metadata.description ?? "", /^2\b/);
    }

    for (const festivals of [
      [],
      [season(2026, "one"), season(2028, "two")],
      [season(2028, "one"), season(undefined, "two")],
    ]) {
      const eyebrow = renderEyebrow(festivals);
      assert.ok(eyebrow);
      assert.doesNotMatch(eyebrow, /\d/);
      const metadata = homeMetadata(language, festivals);
      assert.equal(resolveTitle(metadata.title, "%s · Loud Weekend").absolute, "Loud Weekend");
      assert.equal(metadata.openGraph?.title, "Loud Weekend");
      assert.equal(metadata.twitter?.title, "Loud Weekend");
    }
  });
}

import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "cheerio";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { LanguageProvider, translate } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { DatabaseCatalogRepository } from "../lib/catalog/repository.ts";
import { artist as fixture, festival } from "./support/catalog.ts";

const spotifyId = "1234567890123456789012";
const checkedAt = new Date("2026-12-13T14:41:59.558Z");
// The columns of an artist whose page answered 500, with synthetic values.
const row = {
  id: "artist",
  slug: fixture.slug,
  name: fixture.name,
  aliases: [],
  origin: null,
  genres: [],
  biography: null,
  identities: [{ provider: "spotify", externalId: spotifyId }],
  identityState: "LINKED",
  links: [
    {
      label: "Spotify",
      url: `https://open.spotify.com/artist/${spotifyId}`,
      source: "spotify",
      verified: true,
    },
  ],
  spotifyPopularity: 33,
  spotifyFollowers: 70153n,
  spotifyStatsCheckedAt: checkedAt,
  spotifyStatsArtistId: spotifyId,
  spotifyStatsSourceUrl: `https://api.spotify.com/v1/artists/${spotifyId}`,
  topTracks: [],
  recentSetlists: [],
  provenance: [],
  formerArtists: [],
  freshness: {},
};

async function renderStoredArtist(stored, language = "en") {
  const artistRow = { ...row, ...stored };
  const edition = {
    id: "edition",
    festival,
    recordState: "CURRENT",
    year: festival.editionYear,
    status: "PARTIAL",
    ticketStatus: "UNKNOWN",
    completeness: "PARTIAL",
    startDate: new Date(festival.startDate),
    endDate: new Date(festival.endDate),
    sourceUpdatedAt: checkedAt,
    snapshotAt: null,
    provenance: [],
    sources: [],
    playlists: [],
    playlistLinks: [],
    lineup: [{ billing: "LINEUP", status: "ANNOUNCED", position: 0, artist: artistRow }],
    lineupDays: [],
    timetable: [],
  };
  const snapshot = {
    festivalEdition: { findMany: async () => [edition] },
    artist: { findMany: async () => [artistRow] },
    editionLifecycleProposalSnapshot: { groupBy: async () => [] },
    ticketOfferProposalSnapshot: { findMany: async () => [] },
  };
  const { artists, festivals } = await new DatabaseCatalogRepository({
    $transaction: (read) => read(snapshot),
  }).read();
  return renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(
        LocalPlannerProvider,
        null,
        h(ArtistDetail, { artist: artists[0], appearances: festivals, legacySlugs: {} }),
      ),
    ),
  );
}

for (const language of ["en", "de", "ru"])
  test(`an artist stored without refresh intervals keeps a page in ${language}`, async () => {
    const html = await renderStoredArtist({}, language);
    assert.ok(html.includes(`<h1>${row.name}</h1>`));
    assert.ok(html.includes(`href="${row.links[0].url}"`));
    const appearance = load(html)(`.appearances a[href="/festivals/${festival.slug}/2027/"]`);
    assert.equal(appearance.find("strong").text(), festival.name);
    assert.match(appearance.text(), /10.*12.*2027.*Sample City/);
    assert.ok(html.includes(translate(language, "sourcesAndIdentities")));
    assert.doesNotMatch(html, /freshnessNote|undefined|NaN/);
  });

test("a stored origin or song needs no genre and no text to be shown", async () => {
  for (const [language, origin] of [
    ["en", "Origin:</strong> Norway"],
    ["de", "Herkunft:</strong> Norwegen"],
    ["ru", "Происхождение:</strong> Норвегия"],
  ]) {
    const [profile, topTracks] = ["profile", "topTracks"].map((key) => translate(language, key));
    const sections = [];
    for (const stored of [{ origin: "Norway" }, { topTracks: ["Anthem"] }, {}]) {
      const html = await renderStoredArtist({ ...stored, spotifyFollowers: null }, language);
      sections.push(html.match(/<div class="festivalLayout">.*?<div class="sourceNote">/)?.[0]);
    }
    const [onlyOrigin, onlySongs, nothing] = sections;
    assert.ok(onlyOrigin?.includes(profile) && onlyOrigin.includes(origin), onlyOrigin);
    assert.ok(onlySongs?.includes(topTracks) && onlySongs.includes("<li>Anthem</li>"), onlySongs);
    assert.ok(!onlySongs.includes(profile), "no empty profile");
    assert.doesNotMatch(nothing, /<section|<h2/);
  }
});

test("a refresh interval is shown only with a real check of a resolved profile", async () => {
  const interval = { checkedAt: "2026-10-01", refreshAfter: "2026-10-01", cadenceDays: 90 };
  for (const stored of [
    // Stored with a new artist, before any check.
    { freshness: { profile: interval, music: interval, setlists: interval } },
    { enrichmentCheckedAt: checkedAt, enrichmentReason: "no_exact_match" },
  ])
    assert.doesNotMatch(await renderStoredArtist(stored), /freshnessNote/);

  for (const [language, promise] of [
    ["en", "Profile compared with MusicBrainz every 90 days · checked 2026-12-13"],
    ["de", "Profil wird alle 90 Tage mit MusicBrainz abgeglichen · geprüft 2026-12-13"],
    ["ru", "Профиль сверяется с MusicBrainz каждые 90 дней · проверено 2026-12-13"],
  ]) {
    const stored = { enrichmentCheckedAt: checkedAt, enrichmentReason: null };
    const html = await renderStoredArtist(stored, language);
    assert.ok(html.includes(`<p class="freshnessNote">${promise}</p>`), html);
  }
});

test("each official link names its site or network, the artist and the new tab", async () => {
  const link = { label: "Social profile", source: "musicbrainz", verified: true };
  const links = [
    { ...link, label: "Official site", source: "official", url: "https://artist.example.test/" },
    { ...link, url: "https://www.instagram.com/artist/" },
    { ...link, url: "https://x.com/artist" },
    { ...link, url: "https://www.tiktok.com/@artist", withdrawnReason: "gone" },
    { ...link, url: "https://www.facebook.com/artist", verified: false },
  ];
  for (const [language, website, newTab] of [
    ["en", "Official website", "opens in a new tab"],
    ["de", "Offizielle Website", "öffnet in einem neuen Tab"],
    ["ru", "Официальный сайт", "откроется в новой вкладке"],
  ]) {
    const html = await renderStoredArtist({ links }, language);
    for (const [label, { url }] of [
      [website, links[0]],
      ["Instagram", links[1]],
      ["X", links[2]],
    ]) {
      const name = `aria-label="${label}: ${row.name} (${newTab})"`;
      const anchor = `<a href="${url}" target="_blank" rel="noreferrer" ${name}>${label} ↗</a>`;
      assert.ok(html.replaceAll("<!-- -->", "").includes(anchor), html);
    }
    assert.doesNotMatch(html, /tiktok|facebook/);
  }
});

test("the sources section is left out only when nothing is stored for it", async () => {
  const empty = { identities: [], links: [], spotifyStatsCheckedAt: null };
  for (const identities of [[], [{ provider: "spotify", externalId: "" }]]) {
    const html = await renderStoredArtist({ ...empty, identities });
    assert.ok(html.includes(`<h1>${row.name}</h1>`));
    assert.doesNotMatch(html, /artistSources/);
  }

  const source = "https://artist.example.test/";
  for (const [stored, content] of [
    [{ identities: row.identities }, `<code>spotify: ${spotifyId}</code>`],
    [{ provenance: [{ field: "name", source: "official", url: source, checkedAt }] }, source],
    [{ enrichmentCheckedAt: checkedAt, enrichmentReason: null }, "freshnessNote"],
  ]) {
    const html = await renderStoredArtist({ ...empty, ...stored });
    const section = html.match(/<details class="artistSources">.*?<\/details>/)?.[0];
    assert.ok(section?.includes(content), content);
  }
});

test("unusable stored setlists are left out one by one", async () => {
  for (const recentSetlists of [null, {}, [null, { date: "2026-03-01" }]])
    assert.doesNotMatch(await renderStoredArtist({ recentSetlists }), /artistSetlists/);

  const [setlist] = fixture.recentSetlists;
  const html = await renderStoredArtist({
    recentSetlists: [{ ...setlist, date: "2026-03-01", venue: { name: "Hall" } }, setlist],
  });
  assert.ok(html.includes(`<span>${setlist.venue}</span>`));
  assert.doesNotMatch(html, /2026-03-01/);
});

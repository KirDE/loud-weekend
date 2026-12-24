import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
    assert.ok(html.includes(`<strong>${festival.name} ${festival.editionYear}</strong>`));
    assert.ok(html.includes(translate(language, "sourcesAndIdentities")));
    assert.doesNotMatch(html, /freshnessNote|undefined|NaN/);
  });

test("the refresh intervals need all three stored sections", async () => {
  const { profile, music, setlists } = fixture.freshness;
  for (const freshness of [
    null,
    [],
    { profile },
    { profile, music, setlists: null },
    { profile, music, setlists: { ...setlists, cadenceDays: undefined } },
  ])
    assert.doesNotMatch(await renderStoredArtist({ freshness }), /freshnessNote/);

  const complete = {
    profile: { ...profile, cadenceDays: 90 },
    music: { ...music, cadenceDays: 14 },
    setlists: { ...setlists, cadenceDays: 7 },
  };
  assert.match(
    await renderStoredArtist({ freshness: complete }),
    /freshnessNote">[^<]*every 90 days; music every 14 days; setlists every 7 days\.</,
  );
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
    [{ freshness: fixture.freshness }, "freshnessNote"],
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

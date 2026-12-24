import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminPlaylistGaps } from "../components/AdminPlaylistGaps.tsx";
import { FestivalPlaylistActions } from "../components/FestivalPlaylistActions.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { festival } from "./support/catalog.ts";

const lines = (language, element) =>
  renderToStaticMarkup(createElement(LanguageProvider, { initialLanguage: language }, element))
    .replaceAll("<!-- -->", "")
    .split(/<[^>]*>/)
    .map((line) => line.trim())
    .filter(Boolean);
const missing = (language, playlistRefreshFailures, item = festival) =>
  lines(
    language,
    createElement(FestivalPlaylistActions, {
      item,
      playlistRefreshFailures,
      showPlaceholder: true,
    }),
  );

for (const [language, listen, soon, preparing, tooFewSongs] of [
  [
    "en",
    "Listen",
    "Playlist coming soon",
    "Playlist is being prepared",
    "Not available yet: too few verified songs",
  ],
  [
    "de",
    "Anhören",
    "Playlist folgt",
    "Playlist wird vorbereitet",
    "Noch nicht verfügbar: zu wenige bestätigte Titel",
  ],
  [
    "ru",
    "Слушать",
    "Плейлист скоро появится",
    "Плейлист готовится",
    "Пока недоступен: подтверждено слишком мало треков",
  ],
])
  test(`a missing playlist names its state in ${language}`, () => {
    assert.deepEqual(missing(language), [listen, preparing]);
    assert.deepEqual(missing(language, {}, { ...festival, headliners: [] }), [listen, soon]);
    const both = missing(language, { spotify: "tooFewSongs", youtubeMusic: "tooFewSongs" });
    assert.equal(both.filter((line) => line === tooFewSongs).length, 2);
    assert.ok(!both.includes(preparing));
  });

const gap = {
  slug: "gap-fest",
  name: "Gap Fest",
  year: 2027,
  provider: "youtube_music",
  artistsSince: "2026-12-01T10:00:00.000Z",
  reason: "tooFewSongs",
  waitsForSpotify: true,
  diagnostic: "playlist_worker_failed stage=spotify_discovery reason=spotify_discovery_empty",
  retryAt: "2026-12-25T10:00:00.000Z",
};
test("operators read the reason, the last diagnostic and the next attempt", () => {
  assert.deepEqual(lines("en", createElement(AdminPlaylistGaps, { gaps: [gap] })), [
    "No playlist",
    "Gap Fest 2027 · YouTube Music",
    "YouTube Music needs the Spotify song list first. State of Spotify: " +
      "Too few songs are verified. The search is repeated.",
    `Last run: ${gap.diagnostic}`,
    `First artists published: ${gap.artistsSince} · Next attempt: ${gap.retryAt}`,
  ]);
  const noJob = {
    slug: gap.slug,
    name: gap.name,
    year: 2027,
    provider: "spotify",
    reason: "noJob",
  };
  for (const [language, reason, dates] of [
    ["en", "There is no job.", "First artists published: unknown · Next attempt: —"],
    [
      "de",
      "Es gibt keinen Auftrag.",
      "Erste Künstler veröffentlicht: unbekannt · Nächster Versuch: —",
    ],
    ["ru", "Задания нет.", "Первые артисты опубликованы: неизвестно · Следующая попытка: —"],
  ]) {
    const [, heading, text, last] = lines(
      language,
      createElement(AdminPlaylistGaps, { gaps: [noJob] }),
    );
    assert.equal(heading, "Gap Fest 2027 · Spotify");
    assert.ok(text.startsWith(reason), text);
    assert.equal(last, dates);
  }
});

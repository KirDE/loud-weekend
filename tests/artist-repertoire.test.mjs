import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { artist, festival } from "./support/catalog.ts";

const trackId = "a".repeat(22);
const videoId = "abc-DEF_123";
const checkedAt = "2026-12-01T09:00:00.000Z";
const song = (title, id) => ({ title, trackId: id, reason: "top_track" });
const page = (language, repertoire) =>
  renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(
        LocalPlannerProvider,
        null,
        h(ArtistDetail, {
          artist: { ...artist, repertoire },
          appearances: [festival],
          legacySlugs: {},
        }),
      ),
    ),
  );

const copy = {
  en: {
    open: "Open player",
    openAll: "Open player with all songs",
    none: "No verified songs yet.",
    missing: "No verified match",
  },
  de: {
    open: "Player öffnen",
    openAll: "Player mit allen Titeln öffnen",
    none: "Noch keine geprüften Titel.",
    missing: "Kein geprüfter Treffer",
  },
  ru: {
    open: "Открыть плеер",
    openAll: "Открыть плеер со всеми песнями",
    none: "Проверенных песен пока нет.",
    missing: "Нет подтверждённого совпадения",
  },
};

for (const [language, t] of Object.entries(copy)) {
  test(`the artist page links the songs of each provider in order (${language})`, () => {
    const html = page(language, {
      spotify: { checkedAt, songs: [song("Second Hit", trackId), song("Anthem", "b".repeat(22))] },
      youtube_music: { checkedAt, songs: [song("Second Hit", null), song("Anthem", videoId)] },
    });
    const links = [...html.matchAll(/<a href="([^"]*)"[^>]*>(Second Hit|Anthem) ↗<\/a>/g)];
    assert.deepEqual(
      links.map(([, href, title]) => [href, title]),
      [
        [`https://open.spotify.com/track/${trackId}`, "Second Hit"],
        [`https://open.spotify.com/track/${"b".repeat(22)}`, "Anthem"],
        [`https://music.youtube.com/watch?v=${videoId}`, "Anthem"],
      ],
    );
    assert.ok(html.includes(`<span>Second Hit</span><small>${t.missing}</small>`));
    for (const provider of ["Spotify", "YouTube Music"])
      assert.ok(html.includes(`aria-label="${t.open}: Anthem (${provider})"`));
    assert.ok(!html.includes(t.none));
    assert.doesNotMatch(html, /<iframe|src="https:/, "nothing may load from a provider");
  });

  test(`one player for all songs needs two YouTube matches (${language})`, () => {
    const blocks = (...ids) => {
      const songs = ids.map((id, index) => song(`Song ${index}`, id));
      const spotify = { checkedAt, songs: [song("Anthem", trackId), song("Encore", trackId)] };
      const html = page(language, { spotify, youtube_music: { checkedAt, songs } });
      assert.doesNotMatch(html, /<iframe|src="https:/, "nothing may load from a provider");
      return html.split("<h3>YouTube Music</h3>");
    };
    const button = `aria-label="${t.openAll} (YouTube Music)">${t.openAll}</button><ol>`;
    const [spotify, youtube] = blocks(videoId, null, "xyz_DEF-456");
    assert.ok(youtube.includes(button));
    assert.ok(!spotify.includes(t.openAll));
    assert.ok(!blocks(videoId, null).join().includes(t.openAll));
  });

  test(`a provider or an artist without verified songs says so once (${language})`, () => {
    const count = (html) => html.split(t.none).length - 1;
    for (const repertoire of [undefined, {}, { spotify: { checkedAt, songs: [] } }]) {
      const html = page(language, repertoire);
      assert.equal(count(html), 1);
      assert.doesNotMatch(html, /<h3>/);
    }
    const spotify = { checkedAt, songs: [song("Anthem", trackId)] };
    for (const youtube_music of [undefined, { checkedAt, songs: [song("Anthem", null)] }]) {
      const html = page(language, { spotify, youtube_music });
      assert.ok(html.includes(`<h3>YouTube Music</h3><p>${t.none}</p>`));
      assert.equal(count(html), 1);
    }
  });
}

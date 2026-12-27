import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ArtistDetail } from "../components/ArtistDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { mostPlayedLive } from "../lib/catalog/artist-setlists.ts";
import { fetchRecentSetlists } from "../lib/catalog/recent-setlists.ts";
import { artist, festival } from "./support/catalog.ts";

const mbid = "11111111-2222-4333-8444-555555555555";
const now = () => new Date("2026-12-20T12:00:00Z");
const day = (date, index, ...songs) => ({
  id: "1234abc" + index,
  eventDate: date,
  url: `https://www.setlist.fm/setlist/synthetic/2026/hall-1234abc${index}.html`,
  artist: { mbid },
  venue: { name: "Sample Hall", city: { name: "Sample City" } },
  sets: { set: songs.length ? [{ song: songs }] : [] },
});
const read = (...setlist) =>
  fetchRecentSetlists(
    {},
    { catalogueId: "synthetic", setlistMbid: mbid },
    { request: async () => Response.json({ setlist }), apiKey: "synthetic", now },
  );

test("empty set lists, covers, medleys, taped music and guests follow the documented rules", async () => {
  const evidence = await read(
    day("19-12-2026", 1),
    day("18-12-2026", 2, { name: "Intro", tape: true }, { name: "Hit" }, { name: "Hit (Reprise)" }),
    day("17-12-2026", 3, { name: "Hit", with: { name: "Guest" } }, { name: "Slow / Hit / Fast" }),
    day("16-12-2026", 4, { name: "Intro", tape: true }, { name: "Slow" }, { name: "Only Once" }),
    day("15-12-2026", 5, { name: "Anthem", cover: { name: "Other Band" } }),
    { ...day("14-12-2026", 6, { name: "HIT" }), venue: { name: 7 } },
  );
  assert.deepEqual(
    evidence.shows.map(({ venue, city }) => [venue, city]),
    [...Array(5).fill(["Sample Hall", "Sample City"]), ["", ""]],
  );
  // The empty set list and the show with only a cover are listed, but the ranking does not count them.
  assert.deepEqual(mostPlayedLive(evidence.shows), {
    from: "2026-12-14",
    to: "2026-12-18",
    shows: 4,
    songs: [
      { name: "Hit", shows: 3 },
      { name: "Slow", shows: 2 },
    ],
  });
});

test("too little evidence gives no ranking", async () => {
  const hit = { name: "Hit" };
  const two = [day("18-12-2026", 1, hit), day("17-12-2026", 2, hit), day("16-12-2026", 3)];
  assert.equal(mostPlayedLive((await read(...two)).shows), null);
  const different = ["One", "Two", "Three"].map((name, i) => day("18-12-2026", i, { name }));
  assert.equal(mostPlayedLive((await read(...different)).shows), null);
});

const liveSets = {
  checkedAt: "2026-12-19T03:27:00.000Z",
  shows: [
    {
      date: "2026-12-18",
      venue: "Sample Hall",
      city: "Sample City",
      url: "https://www.setlist.fm/setlist/synthetic/2026/hall-1234abc1.html",
    },
  ],
  mostPlayed: {
    from: "2026-11-02",
    to: "2026-12-18",
    shows: 8,
    songs: [{ name: "Hit", shows: 7 }],
  },
};
const render = (language, extra) =>
  renderToStaticMarkup(
    h(
      LanguageProvider,
      { initialLanguage: language },
      h(
        LocalPlannerProvider,
        null,
        h(ArtistDetail, {
          artist: { ...artist, ...extra },
          appearances: [festival],
          legacySlugs: {},
        }),
      ),
    ),
  );

for (const [language, texts] of Object.entries({
  en: [
    "Most played live recently",
    "Based on the setlists of 8 shows between Nov 2, 2026 and Dec 18, 2026. Covers are not counted.",
    "Hit <small>(7 of 8 shows)</small>",
    "checked <time",
    "Dec 19, 2026</time> · refreshed every 7 days",
  ],
  de: [
    "Zuletzt am häufigsten live gespielt",
    "Grundlage sind die Setlists von 8 Konzerten zwischen dem 02.11.2026 und dem 18.12.2026. " +
      "Coverversionen zählen nicht.",
    "Hit <small>(bei 7 von 8 Konzerten)</small>",
    "19.12.2026</time> · Aktualisierung alle 7 Tage",
  ],
  ru: [
    "Чаще всего играют на последних концертах",
    "Период: 2 нояб. 2026 г. — 18 дек. 2026 г., сетлисты 8 концертов. Каверы не учитываются.",
    "Hit <small>(на 7 из 8 концертов)</small>",
    "19 дек. 2026 г.</time> · обновление каждые 7 дней",
  ],
}))
  test(`the ${language} artist page shows the ranking, its basis and the source`, () => {
    const html = render(language, { liveSets }).replaceAll("\u00a0", " ");
    for (const text of texts) assert.ok(html.includes(text), `${text}\n${html}`);
    assert.ok(html.includes("<span>Sample Hall, Sample City</span>"));
    assert.ok(html.includes(`href="${liveSets.shows[0].url}"`));
    assert.match(html, /<a href="https:\/\/www\.setlist\.fm\/"[^>]*>setlist\.fm ↗<\/a>/);
    assert.doesNotMatch(html, /nofollow/);
  });

test("without a ranking or a check the page claims neither", () => {
  const unranked = render("en", { liveSets: { ...liveSets, mostPlayed: null } });
  assert.doesNotMatch(unranked, /Most played live/);
  assert.match(unranked, /Sample Hall, Sample City/);
  assert.doesNotMatch(render("en"), /Most played live|refreshed every 7/);
});

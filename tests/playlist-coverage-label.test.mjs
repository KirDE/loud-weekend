import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalDetail } from "../components/FestivalDetail.tsx";
import { LanguageProvider } from "../components/LanguageProvider.tsx";
import { LocalPlannerProvider } from "../components/LocalPlanner.tsx";
import { FestivalEditionContent } from "../components/PublicCatalogPages.tsx";
import { festival } from "./support/catalog.ts";

const youtubeMusicUrl = "https://music.youtube.com/playlist?list=PLsynthetic";
const recordedAt = "2026-12-02T09:17:29.690Z";
const copy = {
  en: {
    matched: "Artists matched",
    eligible: "Artists eligible at the recorded sync",
    announced: "Artists currently announced",
    partial: "Partial coverage",
    complete: "All eligible artists matched",
    unmatched: "Without a verified match",
    breakdown: "Breakdown by reason:",
    noEligibleTrack: "No eligible track found",
    duplicateTrack: "Matching track already included",
    reported: "Artists reported",
    unknown: "Verified coverage unavailable",
    failed: "Latest refresh failed",
    tracks: "Tracks",
    recorded: ["Last recorded sync:", "Dec 2, 2026"],
  },
  de: {
    matched: "Zugeordnete Künstler",
    eligible: "Beim erfassten Abgleich berücksichtigte Künstler",
    announced: "Derzeit angekündigte Künstler",
    partial: "Teilweise Abdeckung",
    complete: "Alle berücksichtigten Künstler zugeordnet",
    unmatched: "Ohne bestätigte Zuordnung",
    breakdown: "Aufschlüsselung nach Grund:",
    noEligibleTrack: "Kein passender Titel gefunden",
    duplicateTrack: "Passender Titel bereits enthalten",
    reported: "Erfasste Künstler",
    unknown: "Keine verifizierten Angaben zur Abdeckung",
    failed: "Letzte Aktualisierung fehlgeschlagen",
    tracks: "Titel",
    recorded: ["Letzter erfasster Abgleich:", "02.12.2026"],
  },
  ru: {
    matched: "Подобрано артистов",
    eligible: "Учтено артистов на момент зафиксированной синхронизации",
    announced: "Сейчас объявлено артистов",
    partial: "Частичный охват",
    complete: "Все учтённые артисты подобраны",
    unmatched: "Без подтверждённого совпадения",
    breakdown: "Разбивка по причинам:",
    noEligibleTrack: "Не найден подходящий трек",
    duplicateTrack: "Подходящий трек уже добавлен",
    reported: "Указано артистов",
    unknown: "Подтверждённый охват неизвестен",
    failed: "Последнее обновление не удалось",
    tracks: "Треки",
    recorded: ["Последняя зафиксированная синхронизация:", "2 дек. 2026 г."],
  },
};

const lineupOf = (announced) => ({
  headliners: ["Headliner"],
  lineup: Array.from({ length: announced - 1 }, (_, index) => `Act ${index + 1}`),
});
const coverageOf = (matchedArtists, eligibleArtists, unmatchedReasons) => ({
  reportedArtists: matchedArtists,
  verified: { matchedArtists, eligibleArtists, unmatchedReasons },
  tracks: 356,
  recordedAt,
});
const pages = {
  series: (item, props) =>
    createElement(FestivalDetail, { item, festivals: [item], artistSlugs: {}, ...props }),
  edition: (item, props) =>
    createElement(FestivalEditionContent, {
      item: { ...item, recordState: "current", completeness: "partial", provenance: [] },
      ...props,
    }),
};

function renderCard(page, language, item, coverage, failed) {
  const html = renderToStaticMarkup(
    createElement(
      LanguageProvider,
      { initialLanguage: language },
      createElement(
        LocalPlannerProvider,
        null,
        pages[page](
          { ...festival, ...item },
          {
            playlist: {
              youtubeMusicUrl,
              artists: 0,
              tracks: 0,
              updatedAt: recordedAt,
              coverage: { youtubeMusic: coverage },
            },
            playlistRefreshFailures: { youtubeMusic: failed },
          },
        ),
      ),
    ),
  );
  const card = html
    .split(`<div class="playlistDetails"><a href="${youtubeMusicUrl}"`)[1]
    .split("</div>")[0]
    .replaceAll("<!-- -->", "");
  return card.slice(card.indexOf('<span class="playlistCoverage">'));
}

const lines = (html) =>
  html
    .split(/<[^>]*>/)
    .map((line) => line.trim())
    .filter(Boolean);

for (const page of Object.keys(pages)) {
  for (const [language, t] of Object.entries(copy)) {
    test(`${page} page explains 73 matched of 74 eligible for 75 announced in ${language}`, () => {
      const card = renderCard(
        page,
        language,
        lineupOf(75),
        coverageOf(73, 74, { noEligibleTrack: 1 }),
      );
      assert.deepEqual(lines(card), [
        `${t.matched}: 73 / 74 · ${t.tracks}: 356`,
        `${t.eligible}: 74`,
        `${t.announced}: 75`,
        t.partial,
        `${t.unmatched}: 1`,
        t.breakdown,
        `${t.noEligibleTrack}: 1`,
        ...t.recorded,
      ]);
    });

    test(`${page} page nests every reason under the unmatched total in ${language}`, () => {
      const card = renderCard(
        page,
        language,
        lineupOf(75),
        coverageOf(70, 74, { duplicateTrack: 1, noEligibleTrack: 3 }),
      );
      assert.ok(
        card.includes(
          `<span>${t.unmatched}: 4<span class="playlistCoverageReasons">` +
            `<span>${t.breakdown}</span><span>${t.noEligibleTrack}: 3</span>` +
            `<span>${t.duplicateTrack}: 1</span></span></span>`,
        ),
        card,
      );
      const unexplained = lines(renderCard(page, language, lineupOf(75), coverageOf(70, 74)));
      assert.ok(unexplained.includes(`${t.unmatched}: 4`));
      assert.ok(!unexplained.includes(t.breakdown));
    });

    test(`${page} page adds no comparison when the totals are equal in ${language}`, () => {
      assert.deepEqual(lines(renderCard(page, language, lineupOf(74), coverageOf(74, 74))), [
        `${t.matched}: 74 / 74 · ${t.tracks}: 356`,
        `${t.eligible}: 74`,
        t.complete,
        ...t.recorded,
      ]);
    });

    test(`${page} page compares nothing with unavailable coverage in ${language}`, () => {
      assert.deepEqual(lines(renderCard(page, language, lineupOf(75))), [t.unknown]);
      assert.deepEqual(lines(renderCard(page, language, lineupOf(75), undefined, true)), [
        t.failed,
      ]);
      const reported = { reportedArtists: 73, tracks: 356, recordedAt };
      assert.deepEqual(lines(renderCard(page, language, lineupOf(75), reported)), [
        `${t.reported}: 73 · ${t.tracks}: 356`,
        t.unknown,
        ...t.recorded,
      ]);
    });

    test(`${page} page keeps the recorded counts after a failed refresh in ${language}`, () => {
      assert.deepEqual(lines(renderCard(page, language, lineupOf(73), coverageOf(74, 74), true)), [
        t.failed,
        `${t.matched}: 74 / 74 · ${t.tracks}: 356`,
        `${t.eligible}: 74`,
        `${t.announced}: 73`,
        t.complete,
        ...t.recorded,
      ]);
    });
  }
}

test("a paused edition has no current lineup to compare with the recorded sync", () => {
  const item = {
    ...lineupOf(75),
    editionLifecycle: {
      festivalSlug: festival.slug,
      editionYear: festival.editionYear,
      lifecycle: "hiatus",
      announcedReturnYear: null,
      alternativeEvent: null,
      sourceUrl: festival.officialUrl,
      observedAt: "2026-11-23T12:00:00.000Z",
      approvedAt: "2026-11-23T13:00:00.000Z",
    },
  };
  const card = lines(renderCard("series", "en", item, coverageOf(73, 74)));
  assert.ok(card.includes(`${copy.en.eligible}: 74`));
  assert.ok(!card.some((line) => line.startsWith(copy.en.announced)));
});

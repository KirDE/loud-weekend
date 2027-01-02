import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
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
    failed: "Latest refresh failed",
    outdated: "Coverage of the current lineup not verified",
    complete: "All eligible artists matched",
    partial: "Partial coverage",
    unknown: "Verified coverage unavailable",
    tooFewSongs: "Not available yet: too few verified songs",
    reported: "Artists reported: 73",
    eligible: "Artists eligible at the recorded sync: 74",
    announced: "Artists currently announced",
    unmatched: "Without a verified match",
    ofWhich: "of which:",
    noEligibleTrack: "No eligible track found",
    duplicateTrack: "Matching track already included",
    recorded: "Last recorded sync: Dec 2, 2026",
    counts: {
      "1/1": "1/1 artist · 1 track",
      "20/21": "20/21 artists · 21 tracks",
      "73/74": "73/74 artists · 1,362 tracks",
    },
    reportedCounts: "73 artists · 356 tracks",
  },
  de: {
    failed: "Letzte Aktualisierung fehlgeschlagen",
    outdated: "Vollständigkeit für das aktuelle Line-up nicht bestätigt",
    complete: "Alle berücksichtigten Künstler enthalten",
    partial: "Nicht alle berücksichtigten Künstler enthalten",
    unknown: "Vollständigkeit nicht bestätigt",
    tooFewSongs: "Noch nicht verfügbar: zu wenige bestätigte Titel",
    reported: "Erfasste Künstler: 73",
    eligible: "Beim letzten Abgleich berücksichtigte Künstler: 74",
    announced: "Derzeit angekündigte Künstler",
    unmatched: "Ohne bestätigten Treffer",
    ofWhich: "davon:",
    noEligibleTrack: "Kein passender Titel gefunden",
    duplicateTrack: "Passender Titel bereits enthalten",
    recorded: "Letzter erfasster Abgleich: 02.12.2026",
    counts: {
      "1/1": "1/1 Künstler · 1 Titel",
      "20/21": "20/21 Künstler · 21 Titel",
      "73/74": "73/74 Künstler · 1.362 Titel",
    },
    reportedCounts: "73 Künstler · 356 Titel",
  },
  ru: {
    failed: "Последнее обновление не удалось",
    outdated: "Соответствие текущему лайнапу не подтверждено",
    complete: "Треки найдены для всех учтённых артистов",
    partial: "Треки найдены не для всех учтённых артистов",
    unknown: "Полнота плейлиста не подтверждена",
    tooFewSongs: "Пока недоступен: подтверждено слишком мало треков",
    reported: "Указано артистов: 73",
    eligible: "Учтено артистов при последней синхронизации: 74",
    announced: "Сейчас объявлено артистов",
    unmatched: "Без подтверждённого совпадения",
    ofWhich: "из них:",
    noEligibleTrack: "Не найден подходящий трек",
    duplicateTrack: "Подходящий трек уже добавлен",
    recorded: "Последняя известная синхронизация: 2 дек. 2026 г.",
    counts: {
      "1/1": "1/1 артиста · 1 трек",
      "20/21": "20/21 артиста · 21 трек",
      "73/74": "73/74 артистов · 1 362 трека",
    },
    reportedCounts: "73 артиста · 356 треков",
  },
};

const lineupOf = (announced) => ({
  headliners: ["Headliner"],
  lineup: Array.from({ length: announced - 1 }, (_, index) => `Act ${index + 1}`),
});
const coverageOf = (matchedArtists, eligibleArtists, unmatchedReasons, tracks = 356) => ({
  reportedArtists: matchedArtists,
  verified: { matchedArtists, eligibleArtists, unmatchedReasons },
  tracks,
  recordedAt,
});
const reported = { reportedArtists: 73, tracks: 356, recordedAt };
const pages = {
  series: (item, props) =>
    createElement(FestivalDetail, { item, festivals: [item], artistSlugs: {}, ...props }),
  edition: (item, props) =>
    createElement(FestivalEditionContent, {
      item: { ...item, recordState: "current", completeness: "partial", provenance: [] },
      ...props,
    }),
};

/** The parts of the only playlist card on the page. */
function readCard(page, language, item, coverage, failed, url = youtubeMusicUrl) {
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
              youtubeMusicUrl: url,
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
  const $ = load(html);
  const card = $(".playlistDetails");
  assert.equal(card.length, 1);
  const button = card.find("button");
  const tooltip = card.find("[role=tooltip]");
  assert.equal(button.attr("aria-describedby"), tooltip.attr("id"));
  assert.notEqual(tooltip.attr("hidden"), undefined);
  assert.equal(card.find("a").attr("href"), url ?? undefined);
  assert.equal(card.find("button a, a button, [role=tooltip] a").length, 0);
  const [provider, ...status] = button.attr("aria-label").split(": ");
  assert.equal(provider, "YouTube Music");
  const icon = button.find("svg").html();
  const texts = (lines) => lines.get().map((line) => $(line).text());
  const details = texts(tooltip.find("p, li"));
  const reasons = texts(tooltip.find("ul").prev("p"));
  tooltip.remove();
  card.find("a, strong").remove();
  return { status: status.join(": "), icon, counts: card.text().trim(), details, reasons };
}

const shapes = {
  complete: readCard("series", "en", lineupOf(74), coverageOf(74, 74)).icon,
  partial: readCard("series", "en", lineupOf(74), coverageOf(73, 74)).icon,
  unknown: readCard("series", "en", lineupOf(74)).icon,
  failed: readCard("series", "en", lineupOf(74), coverageOf(74, 74), true).icon,
};

test("each state has a shape of its own", () => {
  assert.equal(new Set(Object.values(shapes)).size, 4);
});

for (const page of Object.keys(pages))
  for (const [language, t] of Object.entries(copy)) {
    const read = (announced, ...rest) => readCard(page, language, lineupOf(announced), ...rest);

    test(`${page} page shows only the counts and an icon in ${language}`, () => {
      for (const [ratio, counts] of Object.entries(t.counts)) {
        const [matched, eligible] = ratio.split("/").map(Number);
        const tracks = { "1/1": 1, "20/21": 21, "73/74": 1362 }[ratio];
        const card = read(eligible, coverageOf(matched, eligible, undefined, tracks));
        assert.equal(card.counts.replace(/[\u00a0\u202f]/g, " "), counts);
      }
      assert.equal(read(75, reported).counts, t.reportedCounts);
      assert.equal(read(75).counts, "");
    });

    test(`${page} page explains 73 matched of 74 eligible for 75 announced in ${language}`, () => {
      const card = read(75, coverageOf(73, 74, { noEligibleTrack: 1 }));
      assert.equal(card.status, t.partial);
      assert.equal(card.icon, shapes.partial);
      assert.deepEqual(card.details, [
        t.partial,
        t.eligible,
        `${t.announced}: 75`,
        `${t.unmatched}: 1, ${t.ofWhich}`,
        `${t.noEligibleTrack}: 1`,
        t.recorded,
      ]);
    });

    test(`${page} page nests every reason under the unmatched total in ${language}`, () => {
      const card = read(74, coverageOf(70, 74, { duplicateTrack: 1, noEligibleTrack: 3 }));
      const total = `${t.unmatched}: 4, ${t.ofWhich}`;
      assert.deepEqual(card.reasons, [total]);
      assert.deepEqual(card.details, [
        t.partial,
        t.eligible,
        total,
        `${t.noEligibleTrack}: 3`,
        `${t.duplicateTrack}: 1`,
        t.recorded,
      ]);
      const unexplained = read(74, coverageOf(70, 74));
      assert.deepEqual(unexplained.reasons, []);
      assert.ok(unexplained.details.includes(`${t.unmatched}: 4`));
    });

    test(`${page} page calls only equal totals complete in ${language}`, () => {
      const equal = read(74, coverageOf(74, 74));
      assert.equal(equal.status, t.complete);
      assert.equal(equal.icon, shapes.complete);
      assert.deepEqual(equal.details, [t.complete, t.eligible, t.recorded]);

      for (const announced of [73, 75]) {
        const other = read(announced, coverageOf(74, 74));
        assert.equal(other.status, t.outdated);
        assert.equal(other.icon, shapes.unknown);
        assert.deepEqual(other.details, [
          t.outdated,
          t.complete,
          t.eligible,
          `${t.announced}: ${announced}`,
          t.recorded,
        ]);
      }
    });

    test(`${page} page compares nothing with unavailable coverage in ${language}`, () => {
      const unknown = read(75);
      assert.equal(unknown.status, t.unknown);
      assert.equal(unknown.icon, shapes.unknown);
      assert.deepEqual(unknown.details, [t.unknown]);
      const unverified = read(75, reported);
      assert.equal(unverified.status, t.unknown);
      assert.equal(unverified.icon, shapes.unknown);
      assert.deepEqual(unverified.details, [t.unknown, t.reported, t.recorded]);
    });

    test(`${page} page keeps the recorded result after a failed refresh in ${language}`, () => {
      const complete = read(74, coverageOf(74, 74), true);
      assert.equal(complete.status, t.failed);
      assert.equal(complete.icon, shapes.failed);
      assert.deepEqual(complete.details, [t.failed, t.complete, t.eligible, t.recorded]);
      assert.deepEqual(read(74, reported, true).details, [
        t.failed,
        t.unknown,
        t.reported,
        t.recorded,
      ]);
      for (const [url, failed, status] of [
        [youtubeMusicUrl, true, t.failed],
        [youtubeMusicUrl, "tooFewSongs", t.failed],
        [undefined, true, t.failed],
        [undefined, "tooFewSongs", t.tooFewSongs],
      ]) {
        const card = read(74, undefined, failed, url ?? null);
        assert.equal(card.status, status);
        assert.equal(card.icon, shapes.failed);
        assert.deepEqual(card.details, [status]);
        assert.equal(card.counts, "");
      }
    });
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
  const { details, status } = readCard("series", "en", item, coverageOf(74, 74));
  assert.equal(status, copy.en.complete);
  assert.deepEqual(details, [copy.en.complete, copy.en.eligible, copy.en.recorded]);
});

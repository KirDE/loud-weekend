import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const planner = readFileSync(new URL("../components/PlannerPage.tsx", import.meta.url), "utf8");
const playlist = readFileSync(
  new URL("../components/PlaylistBuilder.tsx", import.meta.url),
  "utf8",
);
const headings = readFileSync(new URL("../lib/planner-views.ts", import.meta.url), "utf8");
const views = readFileSync(new URL("../components/FestivalViews.tsx", import.meta.url), "utf8");
const map = readFileSync(new URL("../components/FestivalLocationMap.tsx", import.meta.url), "utf8");
const chrome = readFileSync(new URL("../components/SiteChrome.tsx", import.meta.url), "utf8");
const language = readFileSync(
  new URL("../components/LanguageProvider.tsx", import.meta.url),
  "utf8",
);

test("planner exposes localized EN, DE and RU visible headings and every core control", () => {
  for (const text of [
    "My festival plan",
    "Mein Festivalplan",
    "Мой фестивальный план",
    "Kalender herunterladen (.ics)",
    "Скачать календарь (.ics)",
    "Teilnahme an",
    "Посещение",
    "Private Spotify-Playlist erstellen",
    "Создать приватный плейлист Spotify",
    "Künstlerliste herunterladen",
    "Скачать список артистов",
  ]) {
    assert.ok(
      [planner, playlist, headings].some((source) => source.includes(text)),
      text,
    );
  }
  assert.match(planner, /const \{ language \} = useLanguage\(\)/);
});

test("planner calendar and map expose localized visible and accessible copy", () => {
  for (const text of [
    "Festival calendar",
    "Festivalkalender",
    "Календарь фестивалей",
    "Previous month",
    "Vorheriger Monat",
    "Предыдущий месяц",
    "Festival map",
    "Festivalkarte",
    "Карта фестивалей",
  ]) {
    assert.match(views, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(views, /aria-label=\{t\.previous\}/);
  assert.match(map, /aria-label=\{t\.mapLabel\}/);
});

test("primary navigation uses the translated notification label", () => {
  assert.match(chrome, /\["\/notifications\/", "notifications",/);
  assert.match(chrome, /<span>\{t\(label\)\}<\/span>/);
  for (const text of ["Notifications", "Benachrichtigungen", "Уведомления"])
    assert.match(language, new RegExp(text));
});

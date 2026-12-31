"use client";

import { formatFestivalDateRange } from "@/lib/festival-dates";
import type { FestivalSuggestion as Suggestion } from "@/lib/festival-suggestions/suggestion";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    title: "Suggested by the search for missing festivals",
    otherNames: "Other names",
    country: "Country",
    genres: "Genre",
    visitors: (count: string, year?: number) =>
      `Visitors${year ? ` in ${year}` : ", year unknown"}: ${count}`,
    noSize: "Size unknown",
    source: "Source",
    officialPage: "On the official site",
    onlyYear: (year: number) => `The page names ${year}.`,
    rejectHint: "A rejected festival is not suggested again.",
  },
  de: {
    title: "Vorschlag aus der Suche nach fehlenden Festivals",
    otherNames: "Weitere Namen",
    country: "Land",
    genres: "Genre",
    visitors: (count: string, year?: number) =>
      `Besucher${year ? ` im Jahr ${year}` : ", Jahr unbekannt"}: ${count}`,
    noSize: "Größe unbekannt",
    source: "Quelle",
    officialPage: "Auf der offiziellen Website",
    onlyYear: (year: number) => `Die Seite nennt ${year}.`,
    rejectHint: "Ein abgelehntes Festival wird nicht wieder vorgeschlagen.",
  },
  ru: {
    title: "Предложено поиском новых фестивалей",
    otherNames: "Другие названия",
    country: "Страна",
    genres: "Жанр",
    visitors: (count: string, year?: number) =>
      `Посетителей${year ? ` в ${year} году` : ", год неизвестен"}: ${count}`,
    noSize: "Размер неизвестен",
    source: "Источник",
    officialPage: "На официальном сайте",
    onlyYear: (year: number) => `На странице указан ${year} год.`,
    rejectHint: "Отклонённый фестиваль больше не будет предложен.",
  },
};

/** Why the search suggested this festival. The reviewer checks it before the decision. */
export function FestivalSuggestion({
  suggestion,
  pending,
}: {
  suggestion: Suggestion;
  pending: boolean;
}) {
  const { language, locale } = useLanguage();
  const t = labels[language];
  const { festival, countryCodes, editionYear, edition, genres, size, sourceUrl } = suggestion;
  const countries = new Intl.DisplayNames([locale], { type: "region" });
  const visitors = size && new Intl.NumberFormat(locale).format(size.visitors);
  return (
    <>
      <h4>{t.title}</h4>
      <ul>
        {!!festival.aliases?.length && (
          <li>
            {t.otherNames}: {festival.aliases.join(" · ")}
          </li>
        )}
        <li>
          {t.country}: {countryCodes.map((code) => countries.of(code)).join(" · ")}
        </li>
        <li>
          {t.genres}: {genres.join(" · ")}
        </li>
        <li>{visitors ? t.visitors(visitors, size?.year) : t.noSize}</li>
        <li>
          {t.source}:{" "}
          <a href={sourceUrl} rel="noreferrer" target="_blank">
            {sourceUrl}
          </a>
        </li>
        <li>
          {t.officialPage}:{" "}
          <a href={edition.url} rel="noreferrer" target="_blank">
            {formatFestivalDateRange(edition, locale, t.onlyYear(editionYear))}
          </a>
        </li>
      </ul>
      {edition.excerpt && <blockquote>{edition.excerpt}</blockquote>}
      {pending && <p>{t.rejectHint}</p>}
    </>
  );
}

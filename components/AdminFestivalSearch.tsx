"use client";

import type { FestivalOutcome, LastFestivalSearch } from "@/lib/festival-suggestions/last-search";
import { formatFreshnessDate } from "@/lib/freshness-date";
import { useLanguage } from "./LanguageProvider";

const labels = {
  en: {
    title: "Last search for missing festivals",
    outcomes: {
      new: "New suggestions",
      known: "Already in the catalogue",
      rejected: "Rejected before",
      waiting: "Waiting for a review or publication",
      deferred: "Left for the next search",
      ended: "No longer held",
      belowThreshold: "Fewer than 10,000 visitors",
      noOfficialSite: "Without an official website",
      silent: "No coming edition on the website",
      unreadable: "Website could not be read",
    },
  },
  de: {
    title: "Letzte Suche nach fehlenden Festivals",
    outcomes: {
      new: "Neue Vorschläge",
      known: "Bereits im Katalog",
      rejected: "Früher abgelehnt",
      waiting: "Warten auf Prüfung oder Veröffentlichung",
      deferred: "Für die nächste Suche übrig",
      ended: "Finden nicht mehr statt",
      belowThreshold: "Weniger als 10.000 Besucher",
      noOfficialSite: "Ohne offizielle Website",
      silent: "Keine kommende Ausgabe auf der Website",
      unreadable: "Website nicht lesbar",
    },
  },
  ru: {
    title: "Последний поиск новых фестивалей",
    outcomes: {
      new: "Новые предложения",
      known: "Уже в каталоге",
      rejected: "Отклонены ранее",
      waiting: "Ожидают проверки или публикации",
      deferred: "Отложены до следующего поиска",
      ended: "Больше не проводятся",
      belowThreshold: "Меньше 10\u00a0000 посетителей",
      noOfficialSite: "Без официального сайта",
      silent: "На сайте нет будущего выпуска",
      unreadable: "Сайт не удалось прочитать",
    },
  },
} satisfies Record<string, { title: string; outcomes: Record<FestivalOutcome, string> }>;

/** The counts of the last search for missing festivals. Nothing here starts a search. */
export function AdminFestivalSearch({ search }: { search: LastFestivalSearch }) {
  const { language, locale } = useLanguage();
  const { title, outcomes } = labels[language];
  return (
    <article className="adminPanel">
      <h3>
        {title}: {formatFreshnessDate(search.finishedAt, locale)}
      </h3>
      <ul>
        {Object.entries(outcomes).map(([outcome, label]) => (
          <li key={outcome}>
            {label}: {search.counts[outcome as FestivalOutcome]}
          </li>
        ))}
      </ul>
    </article>
  );
}

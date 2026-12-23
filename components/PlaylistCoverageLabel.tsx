"use client";

import type { PlaylistCoverage } from "@/lib/domain/festival";
import { useLanguage } from "./LanguageProvider";

const copy = {
  en: {
    reasons: {
      noEligibleTrack: "No eligible track found",
      duplicateTrack: "Matching track already included",
      lookupIncomplete: "Lookup incomplete",
    },
    unknown: "Verified coverage unavailable",
    reported: "Artists reported",
    tracks: "Tracks",
    recorded: "Last recorded sync",
    failed: "Latest refresh failed",
    matched: (matched: string, eligible: string) => `Artists matched: ${matched} / ${eligible}`,
    eligible: "Artists eligible at the recorded sync",
    announced: "Artists currently announced",
    unmatched: "Without a verified match",
    breakdown: "Breakdown by reason",
    partial: "Partial coverage",
    complete: "All eligible artists matched",
  },
  de: {
    reasons: {
      noEligibleTrack: "Kein passender Titel gefunden",
      duplicateTrack: "Passender Titel bereits enthalten",
      lookupIncomplete: "Suche unvollständig",
    },
    unknown: "Keine verifizierten Angaben zur Abdeckung",
    reported: "Erfasste Künstler",
    tracks: "Titel",
    recorded: "Letzter erfasster Abgleich",
    failed: "Letzte Aktualisierung fehlgeschlagen",
    matched: (matched: string, eligible: string) =>
      `Zugeordnete Künstler: ${matched} / ${eligible}`,
    eligible: "Beim erfassten Abgleich berücksichtigte Künstler",
    announced: "Derzeit angekündigte Künstler",
    unmatched: "Ohne bestätigte Zuordnung",
    breakdown: "Aufschlüsselung nach Grund",
    partial: "Teilweise Abdeckung",
    complete: "Alle berücksichtigten Künstler zugeordnet",
  },
  ru: {
    reasons: {
      noEligibleTrack: "Не найден подходящий трек",
      duplicateTrack: "Подходящий трек уже добавлен",
      lookupIncomplete: "Поиск не завершён",
    },
    unknown: "Подтверждённый охват неизвестен",
    reported: "Указано артистов",
    tracks: "Треки",
    recorded: "Последняя зафиксированная синхронизация",
    failed: "Последнее обновление не удалось",
    matched: (matched: string, eligible: string) => `Подобрано артистов: ${matched} / ${eligible}`,
    eligible: "Учтено артистов на момент зафиксированной синхронизации",
    announced: "Сейчас объявлено артистов",
    unmatched: "Без подтверждённого совпадения",
    breakdown: "Разбивка по причинам",
    partial: "Частичный охват",
    complete: "Все учтённые артисты подобраны",
  },
};

export function PlaylistCoverageLabel({
  coverage,
  announcedArtists,
  failed,
}: {
  coverage?: PlaylistCoverage;
  announcedArtists?: number;
  failed?: boolean;
}) {
  const { language, locale } = useLanguage();
  const t = copy[language];
  if (!coverage) return <span className="playlistCoverage">{failed ? t.failed : t.unknown}</span>;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const { verified } = coverage;
  const missing = verified ? verified.eligibleArtists - verified.matchedArtists : 0;
  const format = (count: number) => count.toLocaleString(locale);
  return (
    <span className="playlistCoverage">
      {failed && <span>{t.failed}</span>}
      <span>
        {verified
          ? t.matched(format(verified.matchedArtists), format(verified.eligibleArtists))
          : `${t.reported}: ${format(coverage.reportedArtists)}`}{" "}
        · {t.tracks}: {format(coverage.tracks)}
      </span>
      {verified && (
        <span>
          {t.eligible}: {format(verified.eligibleArtists)}
        </span>
      )}
      {verified &&
        announcedArtists !== undefined &&
        announcedArtists !== verified.eligibleArtists && (
          <span>
            {t.announced}: {format(announcedArtists)}
          </span>
        )}
      <span>{verified ? (missing ? t.partial : t.complete) : t.unknown}</span>
      {missing > 0 && (
        <span>
          {t.unmatched}: {format(missing)}
          {verified?.unmatchedReasons && (
            <span className="playlistCoverageReasons">
              <span>{t.breakdown}:</span>
              {(Object.keys(t.reasons) as (keyof typeof t.reasons)[]).map((reason) => {
                const count = verified.unmatchedReasons?.[reason];
                return count ? (
                  <span key={reason}>
                    {t.reasons[reason]}: {format(count)}
                  </span>
                ) : null;
              })}
            </span>
          )}
        </span>
      )}
      <span>
        {t.recorded}:{" "}
        <time dateTime={coverage.recordedAt}>{date.format(new Date(coverage.recordedAt))}</time>
      </span>
    </span>
  );
}

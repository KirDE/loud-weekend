"use client";

import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { PlaylistCoverage } from "@/lib/domain/festival";
import { countedNoun } from "@/lib/festival-count";
import { useLanguage } from "./LanguageProvider";
import { StatusTooltip } from "./StatusTooltip";

const labels = {
  en: {
    failed: "Latest refresh failed",
    outdated: "Coverage of the current lineup not verified",
    complete: "All eligible artists matched",
    partial: "Partial coverage",
    unknown: "Verified coverage unavailable",
    reported: "Artists reported",
    eligible: "Artists eligible at the recorded sync",
    announced: "Artists currently announced",
    unmatched: "Without a verified match",
    ofWhich: "of which",
    reasons: {
      noEligibleTrack: "No eligible track found",
      duplicateTrack: "Matching track already included",
      lookupIncomplete: "Lookup incomplete",
    },
    recorded: "Last recorded sync",
  },
  de: {
    failed: "Letzte Aktualisierung fehlgeschlagen",
    outdated: "Vollständigkeit für das aktuelle Line-up nicht bestätigt",
    complete: "Alle berücksichtigten Künstler enthalten",
    partial: "Nicht alle berücksichtigten Künstler enthalten",
    unknown: "Vollständigkeit nicht bestätigt",
    reported: "Erfasste Künstler",
    eligible: "Beim letzten Abgleich berücksichtigte Künstler",
    announced: "Derzeit angekündigte Künstler",
    unmatched: "Ohne bestätigten Treffer",
    ofWhich: "davon",
    reasons: {
      noEligibleTrack: "Kein passender Titel gefunden",
      duplicateTrack: "Passender Titel bereits enthalten",
      lookupIncomplete: "Suche unvollständig",
    },
    recorded: "Letzter erfasster Abgleich",
  },
  ru: {
    failed: "Последнее обновление не удалось",
    outdated: "Соответствие текущему лайнапу не подтверждено",
    complete: "Треки найдены для всех учтённых артистов",
    partial: "Треки найдены не для всех учтённых артистов",
    unknown: "Полнота плейлиста не подтверждена",
    reported: "Указано артистов",
    eligible: "Учтено артистов при последней синхронизации",
    announced: "Сейчас объявлено артистов",
    unmatched: "Без подтверждённого совпадения",
    ofWhich: "из них",
    reasons: {
      noEligibleTrack: "Не найден подходящий трек",
      duplicateTrack: "Подходящий трек уже добавлен",
      lookupIncomplete: "Поиск не завершён",
    },
    recorded: "Последняя известная синхронизация",
  },
};

/** Each state has its own shape, so nobody has to tell colours apart. */
const icons = {
  complete: <path d="m2 10.5 5.5 5.5L18 4" strokeWidth="3" />,
  partial: (
    <>
      <circle cx="10" cy="10" r="8" />
      <path d="M10 2v16a8 8 0 0 0 0-16" fill="currentColor" stroke="none" />
    </>
  ),
  unknown: (
    <>
      <circle cx="10" cy="10" r="8.5" />
      <path d="M7.5 8A2.5 2.5 0 1 1 11 10.3q-1 .4-1 1.7m0 1.2v1.8" />
    </>
  ),
  failed: <path d="M10 2.5 18.5 17.5h-17zm0 5v4.5m0 1.2V15" />,
};

/** The link to one playlist, the counts of its last sync and an icon that explains them. */
export function PlaylistCard({
  provider,
  title,
  href,
  coverage,
  announcedArtists,
  failed,
}: {
  provider: string;
  title: string;
  href?: string;
  coverage?: PlaylistCoverage;
  announcedArtists?: number;
  failed?: PlaylistRefreshFailures["spotify"];
}) {
  const { language, locale, t } = useLanguage();
  const copy = labels[language];
  const format = (count: number) => count.toLocaleString(locale);
  const date = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });
  const verified = coverage?.verified;
  const missing = verified ? verified.eligibleArtists - verified.matchedArtists : 0;
  const lineupDiffers =
    verified !== undefined &&
    announcedArtists !== undefined &&
    announcedArtists !== verified.eligibleArtists;
  const recorded = verified ? (missing ? "partial" : "complete") : "unknown";
  // A complete match of another number of artists does not prove that the current lineup is covered.
  const outdated = recorded === "complete" && lineupDiffers;
  const status = [
    failed && (!href && failed === "tooFewSongs" ? t("playlistTooFewSongs") : copy.failed),
    outdated && copy.outdated,
    (coverage || !failed) && copy[recorded],
  ].filter((text) => typeof text === "string");
  return (
    <StatusTooltip
      className="playlistDetails"
      name={`${provider}: ${status[0]}`}
      icon={icons[failed ? "failed" : outdated ? "unknown" : recorded]}
      details={
        <>
          {status.map((text, index) => (
            <p key={text}>{index ? text : <strong>{text}</strong>}</p>
          ))}
          {coverage && (
            <>
              <p>
                {verified ? copy.eligible : copy.reported}:{" "}
                {format(verified?.eligibleArtists ?? coverage.reportedArtists)}
              </p>
              {lineupDiffers && (
                <p>
                  {copy.announced}: {format(announcedArtists)}
                </p>
              )}
              {missing > 0 && (
                <p>
                  {copy.unmatched}: {format(missing)}
                  {verified?.unmatchedReasons && `, ${copy.ofWhich}:`}
                </p>
              )}
              {verified?.unmatchedReasons && (
                <ul>
                  {(Object.keys(copy.reasons) as (keyof typeof copy.reasons)[]).map((reason) => {
                    const count = verified.unmatchedReasons?.[reason];
                    return (
                      count && (
                        <li key={reason}>
                          {copy.reasons[reason]}: {format(count)}
                        </li>
                      )
                    );
                  })}
                </ul>
              )}
              <p>
                {copy.recorded}:{" "}
                <time dateTime={coverage.recordedAt}>
                  {date.format(new Date(coverage.recordedAt))}
                </time>
              </p>
            </>
          )}
        </>
      }
    >
      {href ? (
        <a href={href} className="textLink" target="_blank" rel="noreferrer">
          {title}
        </a>
      ) : (
        <strong>{title.replace(" ↗", "")}</strong>
      )}{" "}
      {coverage && (
        <>
          <br />
          {verified
            ? `${format(verified.matchedArtists)}/${format(verified.eligibleArtists)} ` +
              countedNoun(language, verified.eligibleArtists, "artistOfTotal")
            : `${format(coverage.reportedArtists)} ` +
              countedNoun(language, coverage.reportedArtists, "artist")}
          {` · ${format(coverage.tracks)} ${countedNoun(language, coverage.tracks, "track")} `}
        </>
      )}
    </StatusTooltip>
  );
}

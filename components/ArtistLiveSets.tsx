"use client";

import { setlistCheckDays, type ArtistLiveSets } from "@/lib/domain/artist";
import { useLanguage } from "./LanguageProvider";

const dateFormat = (locale: string) =>
  new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" });

export function MostPlayedLive({
  mostPlayed,
}: {
  mostPlayed: NonNullable<ArtistLiveSets["mostPlayed"]>;
}) {
  const { locale, t } = useLanguage();
  const { shows, songs } = mostPlayed;
  const from = dateFormat(locale).format(new Date(mostPlayed.from));
  const to = dateFormat(locale).format(new Date(mostPlayed.to));
  return (
    <section className="artistMostPlayed" aria-labelledby="most-played-live-heading">
      <div className="eyebrow" id="most-played-live-heading">
        {t("mostPlayedLive")}
      </div>
      <p>{t("mostPlayedBasis", { shows, from, to })}</p>
      <ol>
        {songs.map((song) => (
          <li key={song.name}>
            {song.name} <small>({t("playedAtShows", { played: song.shows, shows })})</small>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** setlist.fm requires a followed link to it wherever its data is shown. */
export function SetlistSource({ checkedAt }: { checkedAt: string }) {
  const { locale, t } = useLanguage();
  return (
    <p className="freshnessNote">
      <a href="https://www.setlist.fm/" target="_blank" rel="noreferrer">
        setlist.fm ↗
      </a>
      {" · "}
      {t("checked")}{" "}
      <time dateTime={checkedAt}>{dateFormat(locale).format(new Date(checkedAt))}</time>
      {" · "}
      {t("setlistsRefreshed", { days: setlistCheckDays })}
    </p>
  );
}

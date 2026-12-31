"use client";

import type { ReactNode } from "react";
import { linkNetwork, officialSiteLabel } from "@/lib/artist-links";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { sharedSeasonYear } from "@/lib/catalog/seasons";
import { localizedCountryName } from "@/lib/country-names";
import { type ArtistProfile, profileCheckDays } from "@/lib/domain/artist";
import type { Festival } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { festivalNoun } from "@/lib/festival-count";
import { shortFestivalDates } from "@/lib/festival-dates";
import { festivalPlace } from "@/lib/festival-place";
import { ticketStateLabel } from "@/lib/tickets";
import { MostPlayedLive, SetlistSource } from "./ArtistLiveSets";
import { ArtistPicture, ArtistText } from "./ArtistMedia";
import { ArtistRepertoire } from "./ArtistRepertoire";
import Link from "./CatalogLink";
import { CorrectionReportForm } from "./CorrectionReportForm";
import { useLanguage } from "./LanguageProvider";
import { CancelledMark } from "./LineupByDay";
import { ArtistFavoriteButton, UnsavedPlanNotice } from "./LocalPlanner";
import { PageName } from "./PageName";
import { SharePage } from "./SharePage";

const labels = {
  en: {
    listen: "Listen on Spotify ↗",
    noFestival: "No upcoming festival is listed for this artist.",
    links: "Official links",
  },
  de: {
    listen: "Auf Spotify anhören ↗",
    noFestival: "Für diesen Act ist kein kommendes Festival gelistet.",
    links: "Offizielle Links",
  },
  ru: {
    listen: "Слушать в Spotify ↗",
    noFestival: "Предстоящих фестивалей этого артиста в каталоге нет.",
    links: "Официальные ссылки",
  },
};

type Appearance = Pick<
  Festival,
  "slug" | "name" | "editionYear" | "country" | "countryCode" | "city" | "startDate" | "endDate"
> & { cancelled?: boolean };

/** Date, name, place and ticket state of each festival. An unknown value leaves its place empty. */
function AppearanceList({
  id,
  title,
  items,
  unknownDates,
  children,
}: {
  id: string;
  title: string;
  items: readonly (Appearance & { tickets?: string })[];
  unknownDates?: string;
  children?: ReactNode;
}) {
  const { language, locale } = useLanguage();
  const count = items.filter(({ cancelled }) => !cancelled).length;
  return (
    <section className="appearances" aria-labelledby={id}>
      <div className="lineupHeading">
        <h2 id={id}>{title}</h2>
        {count > 0 && <span>{`${count} ${festivalNoun(language, count)}`}</span>}
      </div>
      {items.length > 0 && (
        <ul>
          {items.map((festival) => {
            const { slug, name, editionYear, cancelled, tickets } = festival;
            const dates = shortFestivalDates(festival, locale);
            return (
              <li key={`${slug}-${editionYear}`}>
                <Link href={`/festivals/${slug}/${editionYear ? `${editionYear}/` : ""}`}>
                  <span>
                    {dates?.days} <small>{dates ? dates.details : unknownDates}</small>
                  </span>
                  <strong>
                    {name}
                    {!dates && editionYear && ` ${editionYear}`}
                    {cancelled && <CancelledMark />}
                  </strong>
                  <span>{festivalPlace(festival, locale)}</span>
                  {tickets && <b>{tickets}</b>}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {children}
    </section>
  );
}

export function ArtistDetail({
  artist,
  legacySlugs,
  appearances,
  pastAppearances = [],
}: {
  artist: ArtistProfile;
  legacySlugs: Readonly<Record<string, string>>;
  appearances: readonly (Appearance & Parameters<typeof ticketStateLabel>[0])[];
  pastAppearances?: readonly Appearance[];
}) {
  const { language, locale, t } = useLanguage();
  const copy = labels[language];
  // Also protect direct consumers, not just the server route projection.
  const coming = appearances.filter((festival) => !editionOnHiatus(festival));
  const year = sharedSeasonYear(coming);
  const ticketState = (festival: (typeof coming)[number]) => {
    const label = ticketStateLabel(festival);
    if (festival.cancelled || !label || label === "ticketsNotConfirmed") return undefined;
    return t(label);
  };
  const verified = artist.links.filter((link) => link.verified);
  const spotify = verified.find(({ url }) => url.startsWith("https://open.spotify.com/artist/"));
  const links = verified.filter((link) => link !== spotify);
  const { spotifyStats, liveSets, media } = artist;
  const followers = spotifyStats?.followers;
  const setlists: ArtistProfile["recentSetlists"] = liveSets?.shows ?? artist.recentSetlists;
  const hasText = artist.biography || media?.texts[language] || media?.texts.en;
  const hasProfile = hasText || artist.origin || artist.genres.length > 0 || followers != null;
  const hasSources =
    Object.values(artist.identities).some(Boolean) ||
    spotifyStats ||
    artist.provenance.length > 0 ||
    artist.profileCheckedAt;
  return (
    <div className="detailPage artistPage">
      <header className="festivalHeader">
        <Link className="back" href="/">
          ← {t("allFestivals")}
        </Link>
        <PageName name={artist.name} />
        {artist.aliases.length > 0 && (
          <p>
            {t("alsoKnownAs")} {artist.aliases.join(", ")}
          </p>
        )}
        <div className="pageActions">
          <ArtistFavoriteButton
            className="primaryButton"
            slug={artist.slug}
            name={artist.name}
            legacySlugs={legacySlugs}
          />
          {spotify && (
            <a className="outlineButton" href={spotify.url} target="_blank" rel="noreferrer">
              <span aria-hidden="true">{"▶\uFE0E "}</span>
              {copy.listen}
            </a>
          )}
          <SharePage title={artist.name} path={`/artists/${artist.slug}/`} />
          <UnsavedPlanNotice />
        </div>
        {media?.picture && <ArtistPicture picture={media.picture} artist={artist.name} />}
      </header>
      <AppearanceList
        id="appearances-heading"
        title={year ? t("appearancesYear", { year }) : t("appearances")}
        unknownDates={t("datesTba")}
        items={[...coming]
          .sort(
            (a, b) =>
              (a.startDate || "9999").localeCompare(b.startDate || "9999") ||
              a.slug.localeCompare(b.slug),
          )
          .map((festival) => ({ ...festival, tickets: ticketState(festival) }))}
      >
        {coming.length === 0 && <p>{copy.noFestival}</p>}
        <p>
          <Link href={`/announcements/?artist=${encodeURIComponent(artist.slug)}`}>
            {publicHistoryCopy[language].artistTimeline}
          </Link>
        </p>
      </AppearanceList>
      {pastAppearances.length > 0 && (
        <AppearanceList
          id="past-appearances-heading"
          title={t("pastAppearances")}
          items={[...pastAppearances].sort(
            (a, b) =>
              (b.startDate || "").localeCompare(a.startDate || "") || a.slug.localeCompare(b.slug),
          )}
        />
      )}
      <div className="festivalLayout">
        <div>
          {hasProfile && (
            <section aria-labelledby="profile-heading">
              <h2 id="profile-heading">{t("profile")}</h2>
              <ArtistText texts={media?.texts} biography={artist.biography} />
              {artist.origin && (
                <p>
                  <strong>{t("origin")}:</strong> {localizedCountryName(artist.origin, locale)}
                </p>
              )}
              {artist.genres.length > 0 && (
                <p>
                  <strong>{t("genres")}:</strong> {artist.genres.join(" · ")}
                </p>
              )}
              {spotifyStats && followers != null && (
                <p>
                  <strong>{t("spotifyFollowers")}:</strong>{" "}
                  {new Intl.NumberFormat(locale).format(followers)}{" "}
                  <small>
                    · {t("checked")}{" "}
                    <time dateTime={spotifyStats.checkedAt}>
                      {new Intl.DateTimeFormat(locale, {
                        dateStyle: "medium",
                        timeZone: "UTC",
                      }).format(new Date(spotifyStats.checkedAt))}
                    </time>
                  </small>
                </p>
              )}
            </section>
          )}
          <ArtistRepertoire repertoire={artist.repertoire} />
          {artist.topTracks.length > 0 && (
            <section className="artistTracks" aria-labelledby="top-tracks-heading">
              <h2 id="top-tracks-heading">{t("topTracks")}</h2>
              <ol>
                {artist.topTracks.map((track) => (
                  <li key={track}>{track}</li>
                ))}
              </ol>
            </section>
          )}
        </div>
        <div>
          {liveSets?.mostPlayed && <MostPlayedLive mostPlayed={liveSets.mostPlayed} />}
          {setlists.length > 0 && (
            <section className="artistSetlists" aria-labelledby="recent-setlists-heading">
              <h2 id="recent-setlists-heading">{t("recentSetlists")}</h2>
              <ul>
                {setlists.map((setlist) => (
                  <li key={`${setlist.date}-${setlist.url}`}>
                    <strong>
                      <time dateTime={setlist.date}>{setlist.date}</time>
                    </strong>
                    <span>{[setlist.venue, setlist.city].filter(Boolean).join(", ")}</span>
                    <a
                      href={setlist.url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={`${t("viewSetlist")} ${artist.name} ${setlist.date}`}
                    >
                      {t("viewSetlist")} ↗
                    </a>
                  </li>
                ))}
              </ul>
              {liveSets && <SetlistSource checkedAt={liveSets.checkedAt} />}
            </section>
          )}
          {links.length > 0 && (
            <section aria-labelledby="links-heading">
              <h2 id="links-heading">{copy.links}</h2>
              <p className="festivalLinks">
                {links.map((link) => {
                  const website = link.label === officialSiteLabel && t("officialWebsite");
                  const label = linkNetwork(link.url) ?? (website || link.label);
                  return (
                    <a
                      href={link.url}
                      key={link.url}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t("artistLinkName", { label, artist: artist.name })}
                    >
                      {label} ↗
                    </a>
                  );
                })}
              </p>
            </section>
          )}
        </div>
      </div>
      <div className="sourceNote">
        {hasSources && (
          <details className="artistSources">
            <summary>{t("sourcesAndIdentities")}</summary>
            {Object.entries(artist.identities).map(
              ([source, id]) =>
                id && (
                  <p key={source}>
                    <code>
                      {source}: {id}
                    </code>
                  </p>
                ),
            )}
            {spotifyStats && (
              <p>
                <a href={spotifyStats.sourceUrl} target="_blank" rel="noreferrer">
                  {t("spotifyFollowers")}: Spotify Web API · {t("checked")} {spotifyStats.checkedAt}
                </a>
              </p>
            )}
            {artist.provenance.map((item, index) => (
              <p key={`${item.source}-${index}`}>
                <a href={item.url} target="_blank" rel="noreferrer">
                  {item.field}: {item.source} · {t("checked")} {item.checkedAt}
                </a>
              </p>
            ))}
            {artist.profileCheckedAt && (
              <p className="freshnessNote">
                {t("freshnessProfile", { days: profileCheckDays })} · {t("checked")}{" "}
                {artist.profileCheckedAt}
              </p>
            )}
          </details>
        )}
        <CorrectionReportForm identity={{ target: "artist", slug: artist.slug }} />
      </div>
    </div>
  );
}

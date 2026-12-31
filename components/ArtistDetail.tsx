"use client";

import { sharedSeasonYear } from "@/lib/catalog/seasons";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { MostPlayedLive, SetlistSource } from "./ArtistLiveSets";
import { ArtistPicture, ArtistText } from "./ArtistMedia";
import { ArtistRepertoire } from "./ArtistRepertoire";
import Link from "./CatalogLink";
import { CorrectionReportForm } from "./CorrectionReportForm";
import type { Festival } from "@/lib/domain/festival";
import { type ArtistProfile, profileCheckDays } from "@/lib/domain/artist";
import { useLanguage } from "./LanguageProvider";
import { CancelledMark } from "./LineupByDay";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { linkNetwork, officialSiteLabel } from "@/lib/artist-links";
import { countedNoun } from "@/lib/festival-count";
import { localizedCountryName } from "@/lib/country-names";
import { ArtistFavoriteButton, UnsavedPlanNotice } from "./LocalPlanner";

type Appearance = Pick<
  Festival,
  "slug" | "name" | "editionYear" | "countryCode" | "city" | "startDate"
> & { cancelled?: boolean };

function AppearanceList({ title, items }: { title: string; items: readonly Appearance[] }) {
  return (
    <section className="appearances" aria-label={title}>
      <div className="eyebrow">{title}</div>
      {items.map((festival) => (
        <Link
          href={`/festivals/${festival.slug}/${festival.editionYear ? `${festival.editionYear}/` : ""}`}
          key={`${festival.slug}-${festival.editionYear}`}
        >
          <span>{festival.countryCode}</span>
          <strong>
            {festival.name}
            {festival.editionYear && ` ${festival.editionYear}`}
            {festival.cancelled && <CancelledMark />}
          </strong>
          <em>{festival.city}</em>
          <b>→</b>
        </Link>
      ))}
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
  appearances: (Festival & { cancelled?: boolean })[];
  pastAppearances?: readonly Appearance[];
}) {
  const { language, locale, t } = useLanguage();
  // Also protect direct consumers, not just the server route projection.
  appearances = appearances.filter((festival) => !editionOnHiatus(festival));
  const count = appearances.filter(({ cancelled }) => !cancelled).length;
  const festivalWord = countedNoun(language, count, "europeanFestival");
  const year = sharedSeasonYear(appearances);
  const announcement = year ? t("announcedForYear", { year }) : t("artistAnnounced");
  const countLabel = `${count} ${festivalWord}`;
  const sentence =
    language === "ru" ? `${announcement}: ${countLabel}` : `${countLabel} ${announcement}`;
  const setlists: ArtistProfile["recentSetlists"] = artist.liveSets?.shows ?? artist.recentSetlists;
  const hasText = artist.biography || artist.media?.texts[language] || artist.media?.texts.en;
  const hasProfile = hasText || artist.origin || artist.genres.length > 0;
  const hasSources =
    Object.values(artist.identities).some(Boolean) ||
    artist.spotifyStats ||
    artist.provenance.length > 0 ||
    artist.profileCheckedAt;
  return (
    <div className="artistPage">
      <div className="artistToolbar">
        <Link className="back" href="/">
          ← {t("festivalDirectory")}
        </Link>
        <ArtistFavoriteButton slug={artist.slug} name={artist.name} legacySlugs={legacySlugs} />
        <UnsavedPlanNotice />
      </div>
      <div className="artistHero">
        {artist.media?.picture ? (
          <ArtistPicture picture={artist.media.picture} artist={artist.name} />
        ) : (
          <div className="artistMonogram" aria-hidden="true">
            {artist.name[0]}
          </div>
        )}
        <div className="artistHeroText">
          <div className="eyebrow">{t("artist")}</div>
          <h1>{artist.name}</h1>
          <p>{sentence}</p>
          {artist.aliases.length > 0 && (
            <small>
              {t("alsoKnownAs")} {artist.aliases.join(", ")}
            </small>
          )}
        </div>
      </div>
      <section className="artistStats" aria-label="Spotify">
        <p>
          <strong>{t("spotifyFollowers")}:</strong>{" "}
          {artist.spotifyStats?.followers == null
            ? t("statsUnknown")
            : new Intl.NumberFormat(locale).format(artist.spotifyStats.followers)}
        </p>
        {artist.spotifyStats && (
          <small>
            <a
              href={`https://open.spotify.com/artist/${artist.spotifyStats.artistId}`}
              target="_blank"
              rel="noreferrer"
            >
              Spotify ↗
            </a>
            {" · "}
            {t("checked")}{" "}
            <time dateTime={artist.spotifyStats.checkedAt}>
              {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
                new Date(artist.spotifyStats.checkedAt),
              )}
            </time>
          </small>
        )}
      </section>
      <div className="artistActions">
        <Link href={`/announcements/?artist=${encodeURIComponent(artist.slug)}`}>
          {publicHistoryCopy[language].artistTimeline}
        </Link>
        {artist.links
          .filter((link) => link.verified)
          .map((link) => {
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
      </div>
      <ArtistRepertoire repertoire={artist.repertoire} />
      {(hasProfile || artist.topTracks.length > 0) && (
        <section className="artistMetadata">
          {hasProfile && (
            <div>
              <div className="eyebrow">{t("profile")}</div>
              <ArtistText texts={artist.media?.texts} biography={artist.biography} />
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
            </div>
          )}
          {artist.topTracks.length > 0 && (
            <div>
              <div className="eyebrow">{t("topTracks")}</div>
              <ol>
                {artist.topTracks.map((track) => (
                  <li key={track}>{track}</li>
                ))}
              </ol>
            </div>
          )}
        </section>
      )}
      {artist.liveSets?.mostPlayed && <MostPlayedLive mostPlayed={artist.liveSets.mostPlayed} />}
      {setlists.length > 0 && (
        <section className="artistSetlists" aria-labelledby="recent-setlists-heading">
          <div className="eyebrow" id="recent-setlists-heading">
            {t("recentSetlists")}
          </div>
          <ul>
            {setlists.map((setlist) => (
              <li key={`${setlist.date}-${setlist.url}`}>
                <time dateTime={setlist.date}>{setlist.date}</time>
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
          {artist.liveSets && <SetlistSource checkedAt={artist.liveSets.checkedAt} />}
        </section>
      )}
      {(appearances.length > 0 || !pastAppearances.length) && (
        <AppearanceList
          title={year ? t("appearancesYear", { year }) : t("appearances")}
          items={[...appearances].sort(
            (a, b) =>
              (a.startDate || "9999").localeCompare(b.startDate || "9999") ||
              a.slug.localeCompare(b.slug),
          )}
        />
      )}
      {pastAppearances.length > 0 && (
        <AppearanceList
          title={t("pastAppearances")}
          items={[...pastAppearances].sort(
            (a, b) =>
              (b.startDate || "").localeCompare(a.startDate || "") || a.slug.localeCompare(b.slug),
          )}
        />
      )}
      {hasSources && (
        <details className="artistSources">
          <summary>{t("sourcesAndIdentities")}</summary>
          {Object.entries(artist.identities).map(
            ([source, id]) =>
              id && (
                <code key={source}>
                  {source}: {id}
                </code>
              ),
          )}
          {artist.spotifyStats && (
            <a href={artist.spotifyStats.sourceUrl} target="_blank" rel="noreferrer">
              {t("spotifyFollowers")}: Spotify Web API · {t("checked")}{" "}
              {artist.spotifyStats.checkedAt}
            </a>
          )}
          {artist.provenance.map((item, index) => (
            <a href={item.url} key={`${item.source}-${index}`} target="_blank" rel="noreferrer">
              {item.field}: {item.source} · {t("checked")} {item.checkedAt}
            </a>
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
  );
}

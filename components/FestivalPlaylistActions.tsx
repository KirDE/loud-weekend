"use client";

import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { FestivalEdition } from "@/lib/domain/edition";
import type { Festival, PlaylistStatus } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { announcedArtists } from "@/lib/festival-lineup";
import { useLanguage } from "./LanguageProvider";
import { PlaylistCoverageLabel } from "./PlaylistCoverageLabel";

const headings = { en: "Playlist", de: "Playlist", ru: "Плейлист" };
const providers = [
  { key: "spotify", name: "Spotify", title: "spotifyPlaylist" },
  { key: "youtubeMusic", name: "YouTube Music", title: "youtubeMusicPlaylist" },
] as const;

type PlaylistLinks = Pick<Festival, "reviewedPlaylistLinks" | "playlistUrl">;

/** The playlists that exist. Only a link of our own workers has a measured coverage. */
export function festivalPlaylists(item: PlaylistLinks, playlist?: PlaylistStatus) {
  const reviewed = item.reviewedPlaylistLinks;
  const links = {
    spotify: reviewed?.spotify || playlist?.spotifyUrl || item.playlistUrl,
    youtubeMusic: reviewed?.youtube_music || playlist?.youtubeMusicUrl,
  };
  const managed = { spotify: playlist?.spotifyUrl, youtubeMusic: playlist?.youtubeMusicUrl };
  return providers.flatMap((provider) => {
    const href = links[provider.key];
    const coverage =
      href === managed[provider.key] ? playlist?.coverage?.[provider.key] : undefined;
    return href ? [{ ...provider, href, coverage }] : [];
  });
}

/** What the playlists contain, and why a refresh failed. */
export function FestivalPlaylistActions({
  item,
  playlist,
  playlistRefreshFailures,
}: {
  item: PlaylistLinks &
    Partial<Pick<FestivalEdition, "recordState">> &
    Parameters<typeof announcedArtists>[0];
  playlist?: PlaylistStatus;
  playlistRefreshFailures?: PlaylistRefreshFailures;
}) {
  const { language, t } = useLanguage();
  const existing = new Map(festivalPlaylists(item, playlist).map((link) => [link.key, link]));
  const shown = providers.filter(({ key }) => existing.has(key) || playlistRefreshFailures?.[key]);
  if (!shown.length) return null;
  return (
    <section aria-labelledby="playlist-heading">
      <h2 id="playlist-heading">{headings[language]}</h2>
      {shown.map(({ key, title }) => {
        const link = existing.get(key);
        const failed = playlistRefreshFailures?.[key];
        return (
          <div className="playlistDetails" key={key}>
            {link ? (
              <a href={link.href} className="textLink" target="_blank" rel="noreferrer">
                {t(title)}
              </a>
            ) : (
              <strong>{t(title).replace(" ↗", "")}</strong>
            )}
            {!link && failed === "tooFewSongs" ? (
              <span className="playlistCoverage">{t("playlistTooFewSongs")}</span>
            ) : (
              <PlaylistCoverageLabel
                coverage={link?.coverage}
                announcedArtists={
                  item.recordState === "archived" || editionOnHiatus(item)
                    ? undefined
                    : announcedArtists(item).length
                }
                failed={Boolean(failed)}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}

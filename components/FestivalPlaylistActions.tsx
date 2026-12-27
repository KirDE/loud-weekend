"use client";

import type { PlaylistRefreshFailures } from "@/lib/catalog/playlist-refresh-readback";
import type { FestivalEdition } from "@/lib/domain/edition";
import type { Festival, PlaylistStatus } from "@/lib/domain/festival";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { announcedArtists, hasAnnouncedLineup } from "@/lib/festival-lineup";
import { useLanguage } from "./LanguageProvider";
import { PlaylistCoverageLabel } from "./PlaylistCoverageLabel";

export function FestivalPlaylistActions({
  item,
  playlist,
  playlistRefreshFailures,
  showPlaceholder = false,
  standalone = false,
}: {
  item: Pick<Festival, "reviewedPlaylistLinks" | "playlistUrl"> &
    Partial<Pick<FestivalEdition, "recordState">> &
    Parameters<typeof announcedArtists>[0];
  playlist?: PlaylistStatus;
  playlistRefreshFailures?: PlaylistRefreshFailures;
  showPlaceholder?: boolean;
  standalone?: boolean;
}) {
  const { t } = useLanguage();
  const providers = [
    {
      key: "spotify",
      title: "spotifyPlaylist",
      href: item.reviewedPlaylistLinks?.spotify || playlist?.spotifyUrl || item.playlistUrl,
      managedUrl: playlist?.spotifyUrl,
      placeholder: showPlaceholder,
    },
    {
      key: "youtubeMusic",
      title: "youtubeMusicPlaylist",
      href: item.reviewedPlaylistLinks?.youtube_music || playlist?.youtubeMusicUrl,
      managedUrl: playlist?.youtubeMusicUrl,
      placeholder: false,
    },
  ] as const;
  const actions = providers.flatMap(({ key, title, href, managedUrl, placeholder }) => {
    const failed = playlistRefreshFailures?.[key];
    if (href) {
      return [
        <a key={key} href={href} target="_blank" rel="noreferrer">
          <small>{t("listen")}</small>
          <strong>{t(title)}</strong>
          <PlaylistCoverageLabel
            coverage={href === managedUrl ? playlist?.coverage?.[key] : undefined}
            announcedArtists={
              item.recordState === "archived" || editionOnHiatus(item)
                ? undefined
                : announcedArtists(item).length
            }
            failed={Boolean(failed)}
          />
        </a>,
      ];
    }
    if (!failed && !placeholder) return [];
    return [
      <div key={key} className="disabled">
        <small>{t("listen")}</small>
        <strong>
          {t(failed ? title : hasAnnouncedLineup(item) ? "playlistPreparing" : "playlistSoon")}
        </strong>
        {failed === "tooFewSongs" ? (
          <span className="playlistCoverage">{t("playlistTooFewSongs")}</span>
        ) : (
          failed && <PlaylistCoverageLabel failed />
        )}
      </div>,
    ];
  });
  if (!actions.length) return null;
  return standalone ? <div className="actionGrid">{actions}</div> : <>{actions}</>;
}

"use client";

import { useState } from "react";
import type { ArtistRepertoire as Repertoire } from "@/lib/domain/artist";
import { useLanguage } from "./LanguageProvider";

const providers = [
  {
    key: "spotify",
    name: "Spotify",
    link: "https://open.spotify.com/track/",
    player: "https://open.spotify.com/embed/track/",
    height: 152,
  },
  {
    key: "youtube_music",
    name: "YouTube Music",
    link: "https://music.youtube.com/watch?v=",
    player: "https://www.youtube-nocookie.com/embed/",
    height: 240,
  },
] as const;

/** Nothing here may contact a provider before the visitor opens a player. */
export function ArtistRepertoire({ repertoire = {} }: { repertoire?: Repertoire }) {
  const { locale, t } = useLanguage();
  const [openPlayer, setOpenPlayer] = useState("");
  const verified = (key: keyof Repertoire) => repertoire[key]?.songs.some((song) => song.trackId);
  return (
    <section className="artistRepertoire" aria-labelledby="artist-repertoire-heading">
      <h2 className="eyebrow" id="artist-repertoire-heading">
        {t("repertoire")}
      </h2>
      {!providers.some(({ key }) => verified(key)) ? (
        <p>{t("repertoireNone")}</p>
      ) : (
        <>
          <p>{t("repertoirePlayerNote")}</p>
          {providers.map(({ key, name, link, player, height }) => {
            const list = verified(key) && repertoire[key];
            const [first, ...others] =
              repertoire[key]?.songs.flatMap(({ trackId }) => trackId ?? []) ?? [];
            // Without a song title it is the player for all songs.
            const playerFor = (id: string, source: string, song?: string) => {
              const open = openPlayer === id;
              const openText = song ? "repertoireOpenPlayer" : "repertoireOpenAll";
              const action = t(open ? "repertoireClosePlayer" : openText);
              return (
                <>
                  <button
                    type="button"
                    className="outlineButton"
                    aria-label={`${action}${song ? `: ${song}` : ""} (${name})`}
                    onClick={() => setOpenPlayer(open ? "" : id)}
                  >
                    {action}
                  </button>
                  {open && (
                    <iframe
                      src={player + source}
                      title={`${name}: ${song ?? t("repertoireAllSongs")}`}
                      height={height}
                      allow="encrypted-media; fullscreen; picture-in-picture"
                    />
                  )}
                </>
              );
            };
            return (
              <div key={key}>
                <h3>{name}</h3>
                {!list ? (
                  <p>{t("repertoireNone")}</p>
                ) : (
                  <>
                    {/* Spotify has no player for a list of songs. */}
                    {key === "youtube_music" &&
                      others.length > 0 &&
                      playerFor(`${key}-all`, `${first}?playlist=${others.join(",")}`)}
                    <ol>
                      {list.songs.map(({ title, trackId }, index) => {
                        const id = `${key}-${index}`;
                        return (
                          <li key={id}>
                            {trackId ? (
                              <>
                                <a href={link + trackId} target="_blank" rel="noreferrer">
                                  {title} ↗
                                </a>
                                {playerFor(id, trackId, title)}
                              </>
                            ) : (
                              <>
                                <span>{title}</span>
                                <small>{t("repertoireNoMatch")}</small>
                              </>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                    <small>
                      {t("checked")}{" "}
                      <time dateTime={list.checkedAt}>
                        {new Intl.DateTimeFormat(locale, {
                          dateStyle: "medium",
                          timeZone: "UTC",
                        }).format(new Date(list.checkedAt))}
                      </time>
                    </small>
                  </>
                )}
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

"use client";

import { sendProductEvent } from "@/lib/product-events";
import { favoriteArtistLabels, type FavoriteArtistIdentity } from "@/lib/favorite-artist";
import Link from "./CatalogLink";
import { useRef, useState } from "react";
import { playlistDepths, type PlaylistDepth } from "@/lib/playlist-depth";
import { maxPlaylistArtists, maxPlaylistFestivals, playlistLineup } from "@/lib/playlist-selection";
import type { DiscoveryLineups } from "@/lib/discovery-sort";
import type { Festival } from "@/lib/domain/festival";
import { useLocalPlanner, type Attendance } from "./LocalPlanner";
import { PlannerReset } from "./PlannerReset";
import { AccountSyncPanel } from "./AccountSyncPanel";
import { TripBudget } from "./TripBudget";
import { PersonalCalendar } from "./PersonalCalendar";
import { FestivalViews } from "./FestivalViews";
import { SeasonNavigation } from "./SeasonNavigation";
import { calendarEligible, calendarFile, isCalendarAttendance } from "@/lib/planning";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { useLanguage, translate, type Language } from "./LanguageProvider";

type PlannerLabels = {
  eyebrow: string;
  title: string;
  intro: string;
  clear: string;
  calendar: string;
  saved: (count: number) => string;
  empty: string;
  emptyHelp: string;
  datesTba: string;
  noStatus: string;
  going: string;
  maybe: string;
  notGoing: string;
  download: string;
  selection: string;
  build: string;
  artists: (count: number) => string;
  favorites: string;
  attendance: string;
  creating: string;
  createPlaylist: string;
  connectSpotify: string;
  playlistCreated: (tracks: number, unmatched: number) => string;
  playlistFailed: string;
  playlistIntro: string;
  openPlaylist: string;
  fallback: string;
  fallbackHelp: string;
  downloadArtists: string;
  downloadArtistJson: string;
};

const plannerLabels: Record<Language, PlannerLabels> = {
  en: {
    eyebrow: "LOCAL TRIP PLANNER",
    title: "Your festival plan",
    intro:
      "Saved in this browser by default. Sign in below only if you want explicit cross-device sync.",
    clear: "Clear local data",
    calendar: "PERSONAL CALENDAR",
    saved: (count) => `${count} saved ${count === 1 ? "festival" : "festivals"}`,
    empty: "No festivals saved yet.",
    emptyHelp: "Open a festival and choose Save, Going, or Maybe.",
    datesTba: "Dates TBA",
    noStatus: "No status",
    going: "Going",
    maybe: "Maybe",
    notGoing: "Not going",
    download: "Download calendar (.ics)",
    selection: "SELECTION PLAYLIST",
    build: "Build your lineup",
    artists: (count) => `${count} ${count === 1 ? "artist" : "artists"}`,
    favorites: "My artists",
    attendance: "Attendance for",
    creating: "Creating…",
    createPlaylist: "Create private Spotify playlist",
    connectSpotify: "Connect Spotify",
    playlistCreated: (tracks, unmatched) =>
      `Created with ${tracks} tracks${unmatched ? `; ${unmatched} artists could not be matched` : ""}.`,
    playlistFailed: "Playlist creation failed.",
    playlistIntro:
      "Creates one private playlist with one representative track per deduplicated artist.",
    openPlaylist: "Open playlist ↗",
    fallback: "Fallback: export deduplicated artist list",
    fallbackHelp:
      "If sign-in, Spotify credentials, or matching is unavailable," +
      " download this saved selection and import it with a playlist" +
      " transfer tool that supports newline-separated artists.",
    downloadArtists: "Download artist list",
    downloadArtistJson: "Download artist IDs (.json)",
  },
  de: {
    eyebrow: "LOKALER REISEPLANER",
    title: "Dein Festivalplan",
    intro:
      "Standardmäßig in diesem Browser gespeichert. Melde dich nur für eine geräteübergreifende Synchronisierung an.",
    clear: "Lokale Daten löschen",
    calendar: "PERSÖNLICHER KALENDER",
    saved: (count) =>
      `${count} gespeicherte${count === 1 ? "s" : ""} Festival${count === 1 ? "" : "s"}`,
    empty: "Noch keine Festivals gespeichert.",
    emptyHelp: "Öffne ein Festival und wähle Speichern, Dabei oder Vielleicht.",
    datesTba: "Termine offen",
    noStatus: "Kein Status",
    going: "Dabei",
    maybe: "Vielleicht",
    notGoing: "Nicht dabei",
    download: "Kalender herunterladen (.ics)",
    selection: "PLAYLIST-AUSWAHL",
    build: "Stelle dein Line-up zusammen",
    artists: (count) => `${count} Künstler`,
    favorites: "Meine Künstler",
    attendance: "Teilnahme an",
    creating: "Wird erstellt…",
    createPlaylist: "Private Spotify-Playlist erstellen",
    connectSpotify: "Spotify verbinden",
    playlistCreated: (tracks, unmatched) =>
      `Mit ${tracks} Titeln erstellt${unmatched ? `; ${unmatched} Künstler konnten nicht zugeordnet werden` : ""}.`,
    playlistFailed: "Playlist konnte nicht erstellt werden.",
    playlistIntro:
      "Erstellt eine private Playlist mit je einem repräsentativen Titel pro eindeutigem Künstler.",
    openPlaylist: "Playlist öffnen ↗",
    fallback: "Alternative: eindeutige Künstlerliste exportieren",
    fallbackHelp:
      "Wenn Anmeldung, Spotify-Zugang oder Zuordnung nicht verfügba" +
      "r sind, lade diese gespeicherte Auswahl herunter und importi" +
      "ere sie mit einem Playlist-Transferwerkzeug, das zeilengetre" +
      "nnte Künstler unterstützt.",
    downloadArtists: "Künstlerliste herunterladen",
    downloadArtistJson: "Künstler-IDs herunterladen (.json)",
  },
  ru: {
    eyebrow: "ЛОКАЛЬНЫЙ ПЛАН ПОЕЗДКИ",
    title: "Ваш фестивальный план",
    intro:
      "По умолчанию данные сохраняются в этом браузере. Войдите только для синхронизации между устройствами.",
    clear: "Удалить локальные данные",
    calendar: "ЛИЧНЫЙ КАЛЕНДАРЬ",
    saved: (count) => `${count} сохранённых фестивалей`,
    empty: "Фестивали ещё не сохранены.",
    emptyHelp: "Откройте фестиваль и выберите «Сохранить», «Пойду» или «Возможно».",
    datesTba: "Даты уточняются",
    noStatus: "Без статуса",
    going: "Пойду",
    maybe: "Возможно",
    notGoing: "Не пойду",
    download: "Скачать календарь (.ics)",
    selection: "ПЛЕЙЛИСТ ПО ВЫБОРУ",
    build: "Соберите свой лайнап",
    artists: (count) => `${count} артистов`,
    favorites: "Мои артисты",
    attendance: "Посещение",
    creating: "Создание…",
    createPlaylist: "Создать приватный плейлист Spotify",
    connectSpotify: "Подключить Spotify",
    playlistCreated: (tracks, unmatched) =>
      `Создано треков: ${tracks}${unmatched ? `; не удалось сопоставить артистов: ${unmatched}` : ""}.`,
    playlistFailed: "Не удалось создать плейлист.",
    playlistIntro:
      "Создаёт один приватный плейлист с одним характерным треком каждого уникального артиста.",
    openPlaylist: "Открыть плейлист ↗",
    fallback: "Запасной вариант: экспорт уникального списка артистов",
    fallbackHelp:
      "Если вход, доступ к Spotify или сопоставление недоступны, ск" +
      "ачайте сохранённый список и импортируйте его через сервис пе" +
      "реноса плейлистов с поддержкой артистов, разделённых строкам" +
      "и.",
    downloadArtists: "Скачать список артистов",
    downloadArtistJson: "Скачать ID артистов (.json)",
  },
};
const playlistCopy = {
  en: {
    choose: "Choose artists",
    hiatus: "Edition on hiatus",
    noEdition: "No current edition",
    all: "Include all artists",
    favorites: "Include only favorites",
    limit:
      "Spotify accepts up to 250 artists and 50 festivals per request. Narrow the selection or export the artist list.",
  },
  de: {
    choose: "Künstler auswählen",
    hiatus: "Ausgabe pausiert",
    noEdition: "Keine aktuelle Ausgabe",
    all: "Alle Künstler auswählen",
    favorites: "Nur Lieblingskünstler auswählen",
    limit:
      "Spotify erlaubt bis zu 250 Künstler und 50 Festivals. Passe die Auswahl an oder exportiere die Liste.",
  },
  ru: {
    choose: "Выбрать артистов",
    hiatus: "Выпуск на паузе",
    noEdition: "Нет текущего выпуска",
    all: "Включить всех артистов",
    favorites: "Оставить только любимых",
    limit: "Лимит Spotify: 250 артистов и 50 фестивалей. Сократите выбор или экспортируйте список.",
  },
};

const depthCopy = {
  en: {
    label: "Playlist depth",
    quick: "Quick discovery (1 per artist)",
    preview: "Preview (up to 4 per artist)",
    recent: "Recent setlists (up to 8 per artist)",
    recentHelp: "Only verified songs played in the last year; missing evidence stays unresolved.",
    recentMissing:
      "No verified recent-setlist matches. Your selection is saved; export the artist list or choose another mode.",
    providerQuota:
      "The setlist provider request limit was reached. Try again later or export the artist list.",
    deep: "Deep dive (up to 8 per artist)",
    help: "The number of tracks depends on verified Spotify matches.",
    quota:
      "Spotify's request limit was reached before creating the playlist. Try again later or export the artist list.",
    unconfirmed:
      "Spotify did not confirm the complete playlist. Check your Spotify library before trying again.",
  },
  de: {
    label: "Playlist-Umfang",
    quick: "Schnell entdecken (1 pro Künstler)",
    preview: "Vorschau (bis zu 4 pro Künstler)",
    recent: "Aktuelle Setlisten (bis zu 8 pro Künstler)",
    recentHelp: "Nur bestätigte Songs aus dem letzten Jahr; fehlende Belege bleiben ungeklärt.",
    recentMissing:
      "Keine bestätigten aktuellen Setlisten-Treffer. Die Auswahl bleibt gespeichert; " +
      "exportiere die Liste oder wähle einen anderen Modus.",
    providerQuota:
      "Setlisten-Anfragelimit erreicht. Versuche es später erneut oder exportiere die Künstlerliste.",
    deep: "Vertiefen (bis zu 8 pro Künstler)",
    help: "Die Anzahl der Titel hängt von den bestätigten Spotify-Treffern ab.",
    quota:
      "Spotify-Anfragelimit erreicht. Versuche es später erneut oder exportiere die Künstlerliste.",
    unconfirmed:
      "Vollständige Playlist nicht bestätigt. Prüfe deine Spotify-Bibliothek vor einem erneuten Versuch.",
  },
  ru: {
    label: "Объём плейлиста",
    quick: "Знакомство (1 трек на артиста)",
    preview: "Подборка (до 4 треков на артиста)",
    recent: "Недавние сетлисты (до 8 треков на артиста)",
    recentHelp:
      "Только подтверждённые песни за последний год; без данных артист остаётся неразрешённым.",
    recentMissing:
      "Нет подтверждённых совпадений по недавним сетлистам. Выбор сохранён: " +
      "экспортируйте список или выберите другой режим.",
    providerQuota:
      "Лимит запросов сервиса сетлистов исчерпан. Попробуйте позже или экспортируйте список артистов.",
    deep: "Погружение (до 8 треков на артиста)",
    help: "Число треков зависит от подтверждённых совпадений в Spotify.",
    quota:
      "Лимит запросов Spotify исчерпан до создания плейлиста. Попробуйте позже или экспортируйте список артистов.",
    unconfirmed:
      "Spotify не подтвердил создание полного плейлиста. Проверьте медиатеку Spotify перед повторной попыткой.",
  },
};

export function PlannerPage({
  festivals,
  years,
  catalogueArtists,
  lineups,
}: {
  festivals: Festival[];
  years: readonly number[];
  catalogueArtists: FavoriteArtistIdentity[];
  lineups: DiscoveryLineups;
}) {
  const { language } = useLanguage();
  const t = plannerLabels[language];
  const p = useLocalPlanner();
  const copy = playlistCopy[language];
  const depthText = depthCopy[language];
  const [depth, setDepth] = useState<PlaylistDepth>("quick");
  const [syncBusy, setSyncBusy] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const creatingPlaylist = useRef(false);
  const [playlist, setPlaylist] = useState<{
    status: "idle" | "creating" | "created" | "error";
    message?: string;
    url?: string;
    selectionKey?: string;
    unconfirmed?: boolean;
  }>({ status: "idle" });
  const planned = festivals.filter(
    (f) => p.favoriteFestivals.includes(f.slug) || p.editionAttendance(f.slug, f.editionYear),
  );
  const currentBySlug = new Map(festivals.map((f) => [f.slug, f]));
  const selected = [...currentBySlug.values()].flatMap((festival) =>
    p.playlistFestivals.includes(festival.slug) &&
    festival.editionYear !== undefined &&
    !editionOnHiatus(festival)
      ? [{ festivalSlug: festival.slug, editionYear: festival.editionYear }]
      : [],
  );
  const candidates = playlistLineup(
    selected.map((festival) => festival.festivalSlug),
    lineups,
    catalogueArtists,
  );
  const excluded = new Set(p.playlistExcludedArtists ?? []);
  const favorites = new Set(
    p.favoriteArtists.map((key) =>
      key.startsWith("artist:")
        ? key.slice("artist:".length)
        : Object.hasOwn(lineups.legacyFavoriteSlugs, key)
          ? lineups.legacyFavoriteSlugs[key]
          : undefined,
    ),
  );
  const labelCount = new Map<string, number>();
  for (const { name } of candidates) labelCount.set(name, (labelCount.get(name) ?? 0) + 1);
  const artistLabel = (slug: string, name: string) =>
    (labelCount.get(name) ?? 0) > 1 ? `${name} (${slug})` : name;
  const artists = candidates
    .filter(({ slug }) => !excluded.has(slug))
    .map(({ slug, name }) => ({ slug, name, label: artistLabel(slug, name) }))
    .sort((a, b) => a.label.localeCompare(b.label, language));
  const exceedsProviderLimit =
    artists.length > maxPlaylistArtists || selected.length > maxPlaylistFestivals;

  const artistSlugs = artists.map(({ slug }) => slug);
  const selectionKey = JSON.stringify([
    depth,
    selected.map(({ festivalSlug, editionYear }) => `${festivalSlug}:${editionYear}`).sort(),
    artistSlugs.slice().sort(),
  ]);
  const creating = playlist.status === "creating";
  const selectionLocked = syncBusy || creating;
  const visiblePlaylist =
    creating || playlist.unconfirmed || playlist.selectionKey === selectionKey
      ? playlist
      : undefined;

  function selectArtists(favoritesOnly: boolean) {
    const next = new Set(excluded);
    for (const { slug } of candidates) {
      if (favoritesOnly && !favorites.has(slug)) next.add(slug);
      else next.delete(slug);
    }
    p.setPlaylistExclusions([...next]);
  }
  const dated = planned
    .filter(
      (festival) =>
        isCalendarAttendance(p.editionAttendance(festival.slug, festival.editionYear)) &&
        calendarEligible(festival),
    )
    .sort((a, b) => a.startDate!.localeCompare(b.startDate!));
  const calendarYear = dated[0]?.editionYear;
  const calendarFilename =
    calendarYear && dated.every((festival) => festival.editionYear === calendarYear)
      ? `loud-weekend-${calendarYear}.ics`
      : "loud-weekend.ics";
  async function createPlaylist() {
    if (creatingPlaylist.current || syncBusy || !artistSlugs.length || exceedsProviderLimit) return;
    creatingPlaylist.current = true;
    sendProductEvent("PLAYLIST_START", language);
    setPlaylist({ status: "creating", message: t.creating });
    try {
      const response = await fetch("/api/spotify/selection-playlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          artistSlugs,
          editions: selected,
          ...(depth === "quick" ? {} : { depth }),
        }),
      });
      const result = (await response.json()) as {
        error?: string;
        code?: string;
        playlistUrl?: string;
        trackCount?: number;
        unresolved?: string[];
      };
      if (result.code === "recent_unavailable") {
        setPlaylist({ status: "error", selectionKey, message: depthText.recentMissing });
        return;
      }
      if (result.code === "write_unconfirmed") {
        setPlaylist({
          status: "error",
          selectionKey,
          unconfirmed: true,
          message: depthText.unconfirmed,
        });
        return;
      }
      if (response.status === 429) {
        setPlaylist({
          status: "error",
          selectionKey,
          message:
            result.code === "setlist_rate_limited" ? depthText.providerQuota : depthText.quota,
        });
        return;
      }
      if (!response.ok || !result.playlistUrl) throw new Error(t.playlistFailed);
      sendProductEvent("PLAYLIST_SUCCESS", language);
      setPlaylist({
        status: "created",
        selectionKey,
        url: result.playlistUrl,
        message: t.playlistCreated(result.trackCount || 0, result.unresolved?.length || 0),
      });
    } catch {
      setPlaylist({ status: "error", selectionKey, message: t.playlistFailed });
    } finally {
      creatingPlaylist.current = false;
    }
  }
  return (
    <div className="plannerPage">
      <FestivalViews festivals={festivals} />
      <div className="plannerHero">
        <div>
          <div className="eyebrow">{t.eyebrow}</div>
          <h1>{t.title}</h1>
          <p>{t.intro}</p>
          <SeasonNavigation years={years} />
          <Link className="textLink" href="/group-trips/">
            {{ en: "Group trips", de: "Gruppenreisen", ru: "Групповые поездки" }[language]}
          </Link>
        </div>
        <PlannerReset
          disabled={syncBusy || playlist.status === "creating"}
          onOpenChange={setResetOpen}
        />
      </div>
      {p.ready && (
        <>
          <AccountSyncPanel disabled={resetOpen || creating} onBusyChange={setSyncBusy} />
          <TripBudget festivals={festivals} />
          <section className="plannerSection">
            <div className="sectionHeading">
              <div>
                <div className="eyebrow">{t.calendar}</div>
                <h2>{t.saved(planned.length)}</h2>
              </div>
            </div>
            {!planned.length && (
              <div className="lineupEmpty">
                <strong>{t.empty}</strong>
                <span>{t.emptyHelp}</span>
              </div>
            )}
            <div className="planList">
              {planned.map((f) => (
                <article key={f.slug}>
                  <div>
                    <small>
                      {editionOnHiatus(f)
                        ? translate(language, "editionHiatus")
                        : f.startDate || t.datesTba}
                    </small>
                    <Link
                      href={
                        f.editionYear
                          ? `/festivals/${f.slug}/${f.editionYear}/`
                          : `/festivals/${f.slug}/`
                      }
                    >
                      <strong>{f.name}</strong>
                    </Link>
                    <span>
                      {f.city} · {f.countryCode}
                    </span>
                  </div>
                  <select
                    disabled={f.editionYear === undefined}
                    value={p.editionAttendance(f.slug, f.editionYear) ?? ""}
                    aria-label={`${t.attendance} ${f.name}`}
                    onChange={(e) =>
                      p.setEditionAttendance(
                        f.slug,
                        f.editionYear,
                        (e.target.value || undefined) as Attendance | undefined,
                      )
                    }
                  >
                    <option value="">{t.noStatus}</option>
                    <option value="going" disabled={editionOnHiatus(f)}>
                      {t.going}
                    </option>
                    <option value="maybe" disabled={editionOnHiatus(f)}>
                      {t.maybe}
                    </option>
                    <option value="not-going" disabled={editionOnHiatus(f)}>
                      {t.notGoing}
                    </option>
                  </select>
                </article>
              ))}
            </div>
            {!!dated.length && (
              <a
                className="primaryButton"
                href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated))}`}
                download={calendarFilename}
              >
                {t.download}
              </a>
            )}
          </section>
          <PersonalCalendar festivals={festivals} />
          <section className="plannerSection">
            <div className="sectionHeading">
              <div>
                <div className="eyebrow">{t.selection}</div>
                <h2>{t.build}</h2>
              </div>
              <span>{t.artists(artists.length)}</span>
            </div>
            <div className="playlistFestivalGrid">
              {[...currentBySlug.values()].map((f) => {
                const unavailable = editionOnHiatus(f)
                  ? copy.hiatus
                  : f.editionYear === undefined
                    ? copy.noEdition
                    : null;
                return (
                  <label key={f.slug}>
                    <input
                      type="checkbox"
                      disabled={selectionLocked || !!unavailable}
                      checked={!unavailable && p.playlistFestivals.includes(f.slug)}
                      onChange={() => p.togglePlaylistFestival(f.slug)}
                    />
                    <span>
                      {f.name}
                      {unavailable && ` — ${unavailable}`}
                    </span>
                  </label>
                );
              })}
            </div>
            {!!candidates.length && (
              <details className="playlistArtistPicker">
                <summary>{copy.choose}</summary>
                <div className="playlistActions">
                  <button
                    type="button"
                    className="outlineButton"
                    disabled={selectionLocked}
                    onClick={() => selectArtists(false)}
                  >
                    {copy.all}
                  </button>
                  <button
                    type="button"
                    className="outlineButton"
                    disabled={selectionLocked}
                    onClick={() => selectArtists(true)}
                  >
                    {copy.favorites}
                  </button>
                </div>
                <div className="playlistFestivalGrid">
                  {candidates.map(({ slug, name }) => (
                    <label key={slug}>
                      <input
                        type="checkbox"
                        disabled={selectionLocked}
                        checked={!excluded.has(slug)}
                        onChange={() => p.togglePlaylistArtist(slug)}
                      />
                      <span>{artistLabel(slug, name)}</span>
                    </label>
                  ))}
                </div>
              </details>
            )}
            {!artists.length && visiblePlaylist?.message && (creating || playlist.unconfirmed) && (
              <p className={`playlistStatus ${visiblePlaylist.status}`} role="status">
                {visiblePlaylist.message}
              </p>
            )}
            {!!artists.length && (
              <div>
                <label className="lineupSort">
                  {depthText.label}
                  <select
                    value={depth}
                    disabled={selectionLocked}
                    onChange={(event) => setDepth(event.target.value as PlaylistDepth)}
                  >
                    {playlistDepths.map((value) => (
                      <option key={value} value={value}>
                        {depthText[value]}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="playlistActions">
                  <button
                    className="primaryButton"
                    type="button"
                    disabled={selectionLocked || exceedsProviderLimit}
                    onClick={createPlaylist}
                  >
                    {playlist.status === "creating" ? t.creating : t.createPlaylist}
                  </button>
                  <a className="outlineButton" href="/api/spotify/connect">
                    {t.connectSpotify}
                  </a>
                </div>
                <p className={`playlistStatus ${visiblePlaylist?.status ?? "idle"}`} role="status">
                  {visiblePlaylist?.message ||
                    (exceedsProviderLimit
                      ? copy.limit
                      : depth === "quick"
                        ? t.playlistIntro
                        : depth === "recent"
                          ? depthText.recentHelp
                          : depthText.help)}
                  {visiblePlaylist?.url && (
                    <>
                      {" "}
                      <a href={visiblePlaylist.url} target="_blank" rel="noreferrer">
                        {t.openPlaylist}
                      </a>
                    </>
                  )}
                </p>
                <details>
                  <summary>{t.fallback}</summary>
                  <p>{t.fallbackHelp}</p>
                  <a
                    className="outlineButton"
                    href={`data:text/plain;charset=utf-8,${encodeURIComponent(artists.map((a) => a.name).join("\n"))}`}
                    download="loud-weekend-playlist-artists.txt"
                  >
                    {t.downloadArtists}
                  </a>
                  <a
                    className="outlineButton"
                    href={`data:application/json;charset=utf-8,${encodeURIComponent(
                      JSON.stringify({ version: 1, editions: selected, artists }),
                    )}`}
                    download="loud-weekend-playlist-artists.json"
                  >
                    {t.downloadArtistJson}
                  </a>
                </details>
              </div>
            )}
          </section>
          <section className="plannerSection">
            <Link className="outlineButton" href={`/${language}/planner/artists/`}>
              {t.favorites}
            </Link>
            {!!p.favoriteArtists.length && (
              <div className="artistChips">
                {favoriteArtistLabels(p.favoriteArtists, catalogueArtists).map(([key, name]) => (
                  <span key={key}>{name}</span>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

"use client";

import { sendProductEvent } from "@/lib/product-events";
import { namedFavorites, presentArtistSlugs } from "@/lib/favorite-artists";
import Link from "./CatalogLink";
import { useEffect, useRef, useState } from "react";
import { playlistDepths, type PlaylistDepth } from "@/lib/playlist-depth";
import { maxPlaylistArtists, maxPlaylistFestivals, playlistLineup } from "@/lib/playlist-selection";
import { discoveryFavoriteSlugs, type DiscoveryLineups } from "@/lib/discovery-sort";
import type { Festival } from "@/lib/domain/festival";
import { useLocalPlanner, type Attendance } from "./LocalPlanner";
import { PlannerReset } from "./PlannerReset";
import { AccountSyncPanel } from "./AccountSyncPanel";
import { TripBudget } from "./TripBudget";
import { PersonalCalendar } from "./PersonalCalendar";
import { FestivalViews } from "./FestivalViews";
import { PlaylistRosterNotice } from "./PlaylistRosterNotice";
import { SeasonNavigation } from "./SeasonNavigation";
import { calendarEligible, calendarFile, isCalendarAttendance } from "@/lib/planning";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { publicHistoryCopy } from "@/lib/catalog/public-history-copy";
import { countedNoun } from "@/lib/festival-count";
import { useLanguage, translate, type Language } from "./LanguageProvider";

type PlannerLabels = {
  eyebrow: string;
  title: string;
  intro: string;
  clear: string;
  alerts: string;
  calendar: string;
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
  favorites: string;
  attendance: string;
  creating: string;
  createPlaylist: string;
  connectSpotify: string;
  playlistCreated: (tracks: number, unmatched: string[]) => string;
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
    alerts: "Alerts for my saved festivals",
    calendar: "PERSONAL CALENDAR",
    empty: "No festivals saved yet.",
    emptyHelp: "Open a festival and choose Save, Going, or Maybe.",
    datesTba: "No confirmed dates yet",
    noStatus: "No status",
    going: "Going",
    maybe: "Maybe",
    notGoing: "Not going",
    download: "Download calendar (.ics)",
    selection: "SELECTION PLAYLIST",
    build: "Build your lineup",
    favorites: "My artists",
    attendance: "Attendance for",
    creating: "Creating…",
    createPlaylist: "Create private Spotify playlist",
    connectSpotify: "Connect Spotify",
    playlistCreated: (tracks, unmatched) =>
      `Created with ${tracks} tracks` +
      (unmatched.length
        ? `; artists that could not be matched: ${unmatched.length} (${unmatched.join(", ")}).`
        : "."),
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
    alerts: "Benachrichtigungen zu meinen gespeicherten Festivals",
    calendar: "PERSÖNLICHER KALENDER",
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
    favorites: "Meine Künstler",
    attendance: "Teilnahme an",
    creating: "Wird erstellt…",
    createPlaylist: "Private Spotify-Playlist erstellen",
    connectSpotify: "Spotify verbinden",
    playlistCreated: (tracks, unmatched) =>
      `Mit ${tracks} Titeln erstellt` +
      (unmatched.length
        ? `; nicht zugeordnete Künstler: ${unmatched.length} (${unmatched.join(", ")}).`
        : "."),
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
    alerts: "Уведомления о моих сохранённых фестивалях",
    calendar: "ЛИЧНЫЙ КАЛЕНДАРЬ",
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
    favorites: "Мои артисты",
    attendance: "Посещение",
    creating: "Создание…",
    createPlaylist: "Создать приватный плейлист Spotify",
    connectSpotify: "Подключить Spotify",
    playlistCreated: (tracks, unmatched) =>
      `Создано треков: ${tracks}` +
      (unmatched.length
        ? `; не удалось сопоставить артистов: ${unmatched.length} (${unmatched.join(", ")}).`
        : "."),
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
    noEdition: "No current edition",
    noArtists: "No artists listed",
    all: "Include all artists",
    favorites: "Include only favorites",
    limit:
      "Spotify accepts up to 250 artists and 50 festivals per request. Narrow the selection or export the artist list.",
  },
  de: {
    choose: "Künstler auswählen",
    noEdition: "Keine aktuelle Ausgabe",
    noArtists: "Keine Künstler gelistet",
    all: "Alle Künstler auswählen",
    favorites: "Nur Lieblingskünstler auswählen",
    limit:
      "Spotify erlaubt bis zu 250 Künstler und 50 Festivals. Passe die Auswahl an oder exportiere die Liste.",
  },
  ru: {
    choose: "Выбрать артистов",
    noEdition: "Нет текущего выпуска",
    noArtists: "Артисты не указаны",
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
    refused:
      "Spotify refused the request, so no playlist was created. Try again later or export the artist list.",
    noTracks:
      "No suitable Spotify track was found for any selected artist, so no playlist was created. " +
      "Choose other artists or export the artist list.",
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
      "Spotify-Anfragelimit erreicht, bevor die Playlist erstellt wurde. " +
      "Versuche es später erneut oder exportiere die Künstlerliste.",
    refused:
      "Spotify hat die Anfrage abgelehnt, es wurde keine Playlist erstellt. " +
      "Versuche es später erneut oder exportiere die Künstlerliste.",
    noTracks:
      "Für keinen der ausgewählten Künstler wurde ein passender Spotify-Titel gefunden, " +
      "daher wurde keine Playlist erstellt. Wähle andere Künstler oder exportiere die Künstlerliste.",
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
    refused:
      "Spotify отклонил запрос, плейлист не создан. Попробуйте позже или экспортируйте список артистов.",
    noTracks:
      "Ни для одного из выбранных артистов не нашлось подходящего трека в Spotify, плейлист не создан. " +
      "Выберите других артистов или экспортируйте список.",
    unconfirmed:
      "Spotify не подтвердил создание полного плейлиста. Проверьте медиатеку Spotify перед повторной попыткой.",
  },
};

const spotifyCopy = {
  en: {
    checking: "Checking Spotify access…",
    signin: "Sign in to Loud Weekend before connecting Spotify or creating a playlist.",
    signInAction: "Sign in to Loud Weekend",
    disconnected: "Connect Spotify before creating a playlist. Your selection is saved.",
    unavailable:
      "Spotify connection is currently unavailable. You can still export the artist list.",
    failed: "Spotify could not be connected. Try connecting again or export the artist list.",
    unknown: "Could not check Spotify access. Try again or export the artist list.",
    retry: "Check Spotify access again",
  },
  de: {
    checking: "Spotify-Zugang wird geprüft…",
    signin:
      "Melde dich bei Loud Weekend an, bevor du Spotify verbindest oder eine Playlist erstellst.",
    signInAction: "Bei Loud Weekend anmelden",
    disconnected:
      "Verbinde Spotify, bevor du eine Playlist erstellst. Deine Auswahl bleibt erhalten.",
    unavailable:
      "Die Spotify-Verbindung ist derzeit nicht verfügbar. Du kannst die Künstlerliste weiterhin exportieren.",
    failed:
      "Spotify konnte nicht verbunden werden. Versuche es erneut oder exportiere die Künstlerliste.",
    unknown:
      "Der Spotify-Zugang konnte nicht geprüft werden. Versuche es erneut oder exportiere die Künstlerliste.",
    retry: "Spotify-Zugang erneut prüfen",
  },
  ru: {
    checking: "Проверяем доступ к Spotify…",
    signin: "Войдите в Loud Weekend, чтобы подключить Spotify или создать плейлист.",
    signInAction: "Войти в Loud Weekend",
    disconnected: "Подключите Spotify перед созданием плейлиста. Ваш выбор сохранён.",
    unavailable:
      "Подключение Spotify сейчас недоступно. Список артистов по-прежнему можно скачать.",
    failed: "Не удалось подключить Spotify. Попробуйте снова или скачайте список артистов.",
    unknown:
      "Не удалось проверить доступ к Spotify. Попробуйте снова или скачайте список артистов.",
    retry: "Повторить проверку Spotify",
  },
};

const recoveryDepthKey = "loud-weekend-playlist-return-depth";
type SpotifyAccess = "checking" | "signin" | "disconnected" | "unavailable" | "unknown" | "ready";

export function PlannerPage({
  festivals,
  years,
  catalogueArtists,
  lineups,
  alertsAvailable = false,
}: {
  festivals: Festival[];
  years: readonly number[];
  catalogueArtists: { slug: string; name: string }[];
  lineups: DiscoveryLineups;
  alertsAvailable?: boolean;
}) {
  const { language } = useLanguage();
  const t = plannerLabels[language];
  const p = useLocalPlanner();
  const copy = playlistCopy[language];
  const depthText = depthCopy[language];
  const [depth, setDepth] = useState<PlaylistDepth>("quick");
  const accessCopy = spotifyCopy[language];
  const [access, setAccess] = useState<SpotifyAccess>("checking");
  const [accessAttempt, setAccessAttempt] = useState(0);
  const [connectFailed, setConnectFailed] = useState(false);
  const connectHref = `/api/spotify/connect/?planner=${language}`;

  useEffect(() => {
    const url = new URL(window.location.href);
    const outcome = url.searchParams.get("spotify");
    setConnectFailed(outcome === "failed");
    if (outcome) {
      url.searchParams.delete("spotify");
      window.history.replaceState(window.history.state, "", url);
    }
    try {
      const saved = sessionStorage.getItem(recoveryDepthKey);
      sessionStorage.removeItem(recoveryDepthKey);
      const recovered = playlistDepths.find((value) => value === saved);
      if (recovered) setDepth(recovered);
    } catch {
      // The current in-tab selection still works when browser storage is unavailable.
    }
  }, []);

  useEffect(() => {
    let active: AbortController | undefined;
    async function readAccess() {
      active?.abort();
      const { signal } = (active = new AbortController());
      setAccess("checking");
      try {
        const response = await fetch("/api/spotify/status/", { cache: "no-store", signal });
        let next: SpotifyAccess = "unknown";
        if (response.status === 401) next = "signin";
        else {
          const body = await response.json();
          if (response.status === 503 && body.code === "spotify_unavailable") next = "unavailable";
          else if (response.ok && typeof body.connected === "boolean")
            next = body.connected ? "ready" : "disconnected";
        }
        if (!signal.aborted) setAccess(next);
      } catch {
        if (!signal.aborted) setAccess("unknown");
      }
    }
    void readAccess();
    const changed = () => void readAccess();
    window.addEventListener("loud-weekend-authenticated", changed);
    window.addEventListener("loud-weekend-signed-out", changed);
    return () => {
      active?.abort();
      window.removeEventListener("loud-weekend-authenticated", changed);
      window.removeEventListener("loud-weekend-signed-out", changed);
    };
  }, [accessAttempt]);

  function rememberRecoveryDepth() {
    try {
      sessionStorage.setItem(recoveryDepthKey, depth);
    } catch {
      // Recovery links remain usable without session storage.
    }
  }

  useEffect(() => {
    window.addEventListener("loud-weekend-google-redirect", rememberRecoveryDepth);
    return () => window.removeEventListener("loud-weekend-google-redirect", rememberRecoveryDepth);
  });

  function openSignIn() {
    window.dispatchEvent(new Event("loud-weekend-open-sign-in"));
  }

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
  // By first day, then name. Rows that show no date come last.
  const firstDay = (f: Festival) => (!editionOnHiatus(f) && f.startDate) || "9999";
  const planned = festivals
    .filter(
      (f) => p.favoriteFestivals.includes(f.slug) || p.editionAttendance(f.slug, f.editionYear),
    )
    .sort(
      (a, b) => firstDay(a).localeCompare(firstDay(b)) || a.name.localeCompare(b.name, language),
    );
  const currentBySlug = new Map(festivals.map((f) => [f.slug, f]));
  const playlistChoices = [...currentBySlug.values()].sort((a, b) =>
    a.name.localeCompare(b.name, language),
  );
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
  const hasRoster = (slug: string) => !!lineups.artistSlugsByFestival[slug]?.length;
  const emptyFestivals = selected.flatMap(({ festivalSlug }) =>
    hasRoster(festivalSlug) ? [] : [currentBySlug.get(festivalSlug)!.name],
  );
  const excluded = new Set(
    presentArtistSlugs(p.playlistExcludedArtists ?? [], lineups.legacyFavoriteSlugs),
  );
  const favorites = discoveryFavoriteSlugs(p.favoriteArtists, lineups);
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

  function toggleArtist(slug: string) {
    const next = new Set(excluded);
    if (!next.delete(slug)) next.add(slug);
    p.setPlaylistExclusions([...next]);
  }
  function selectArtists(favoritesOnly: boolean) {
    const next = new Set(excluded);
    for (const { slug } of candidates) {
      if (favoritesOnly && !favorites.has(slug)) next.add(slug);
      else next.delete(slug);
    }
    p.setPlaylistExclusions([...next]);
  }
  const dated = planned.filter(
    (festival) =>
      isCalendarAttendance(p.editionAttendance(festival.slug, festival.editionYear)) &&
      calendarEligible(festival),
  );
  const calendarYear = dated[0]?.editionYear;
  const calendarFilename =
    calendarYear && dated.every((festival) => festival.editionYear === calendarYear)
      ? `loud-weekend-${calendarYear}.ics`
      : "loud-weekend.ics";
  async function createPlaylist() {
    if (
      access !== "ready" ||
      creatingPlaylist.current ||
      syncBusy ||
      !artistSlugs.length ||
      exceedsProviderLimit
    ) {
      return;
    }
    creatingPlaylist.current = true;
    setConnectFailed(false);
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
      if (
        response.status === 401 ||
        (response.status === 409 && result.code === "spotify_connection_required") ||
        (response.status === 503 && result.code === "spotify_unavailable")
      ) {
        setAccess(
          response.status === 401
            ? "signin"
            : response.status === 409
              ? "disconnected"
              : "unavailable",
        );
        setPlaylist({ status: "idle" });
        return;
      }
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
      if (result.code === "creation_refused") {
        setPlaylist({ status: "error", selectionKey, message: depthText.refused });
        return;
      }
      if (result.code === "no_suitable_tracks") {
        setPlaylist({ status: "error", selectionKey, message: depthText.noTracks });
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
      const labels = new Map(artists.map(({ slug, label }) => [slug, label]));
      setPlaylist({
        status: "created",
        selectionKey,
        url: result.playlistUrl,
        message: t.playlistCreated(
          result.trackCount || 0,
          (result.unresolved ?? []).map((slug) => labels.get(slug) ?? slug),
        ),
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
          {" · "}
          <Link className="textLink" href={`/${language}/announcements/`}>
            {publicHistoryCopy[language].timeline}
          </Link>
          {alertsAvailable && (
            <>
              {" · "}
              <Link className="textLink" href={`/${language}/notifications/`}>
                {t.alerts}
              </Link>
            </>
          )}
        </div>
        <PlannerReset
          disabled={syncBusy || playlist.status === "creating"}
          onOpenChange={setResetOpen}
        />
      </div>
      {p.ready && (
        <>
          <AccountSyncPanel
            disabled={resetOpen || creating}
            onBusyChange={setSyncBusy}
            spotifyConnectHref={connectHref}
            onSpotifyConnect={rememberRecoveryDepth}
          />
          <TripBudget festivals={festivals} />
          <section className="plannerSection">
            <div className="sectionHeading">
              <div>
                <div className="eyebrow">{t.calendar}</div>
                <h2>
                  {planned.length} {countedNoun(language, planned.length, "savedFestival")}
                </h2>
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
                href={`data:text/calendar;charset=utf-8,${encodeURIComponent(calendarFile(dated, language))}`}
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
              <span>
                {artists.length} {countedNoun(language, artists.length, "artist")}
              </span>
            </div>
            <div className="playlistFestivalGrid">
              {playlistChoices.map((f) => {
                const unavailable = editionOnHiatus(f)
                  ? translate(language, "editionHiatus")
                  : f.editionYear === undefined
                    ? copy.noEdition
                    : null;
                const note = unavailable ?? (hasRoster(f.slug) ? null : copy.noArtists);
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
                      {note && ` — ${note}`}
                    </span>
                  </label>
                );
              })}
            </div>
            <PlaylistRosterNotice
              language={language}
              emptyFestivals={emptyFestivals}
              candidateCount={candidates.length}
              artistCount={artists.length}
            />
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
                        onChange={() => toggleArtist(slug)}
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
                    disabled={selectionLocked || exceedsProviderLimit || access !== "ready"}
                    onClick={createPlaylist}
                  >
                    {playlist.status === "creating" ? t.creating : t.createPlaylist}
                  </button>
                  {access === "signin" && (
                    <button type="button" className="outlineButton" onClick={openSignIn}>
                      {accessCopy.signInAction}
                    </button>
                  )}
                  {(access === "disconnected" || connectFailed) &&
                    access !== "signin" &&
                    access !== "unavailable" && (
                      <a
                        className="outlineButton"
                        href={connectHref}
                        onClick={rememberRecoveryDepth}
                      >
                        {t.connectSpotify}
                      </a>
                    )}
                  {(access === "unknown" || access === "unavailable") && (
                    <button
                      type="button"
                      className="outlineButton"
                      onClick={() => setAccessAttempt((value) => value + 1)}
                    >
                      {accessCopy.retry}
                    </button>
                  )}
                </div>
                <p className={`playlistStatus ${visiblePlaylist?.status ?? "idle"}`} role="status">
                  {visiblePlaylist?.message ||
                    (access === "ready" && !connectFailed
                      ? exceedsProviderLimit
                        ? copy.limit
                        : depth === "quick"
                          ? t.playlistIntro
                          : depth === "recent"
                            ? depthText.recentHelp
                            : depthText.help
                      : connectFailed && (access === "ready" || access === "disconnected")
                        ? accessCopy.failed
                        : accessCopy[access === "ready" ? "unknown" : access])}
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
                {namedFavorites(
                  p.favoriteArtists,
                  catalogueArtists,
                  lineups.legacyFavoriteSlugs,
                ).map(({ key, name }) => (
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

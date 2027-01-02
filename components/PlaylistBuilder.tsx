"use client";

import { sendProductEvent } from "@/lib/product-events";
import { presentArtistSlugs } from "@/lib/favorite-artists";
import { useEffect, useMemo, useRef, useState } from "react";
import { playlistDepths, type PlaylistDepth } from "@/lib/playlist-depth";
import { maxPlaylistArtists, maxPlaylistFestivals, playlistLineup } from "@/lib/playlist-selection";
import { discoveryFavoriteSlugs, type DiscoveryLineups } from "@/lib/discovery-sort";
import type { Festival } from "@/lib/domain/festival";
import { unpackHomeCatalogue, type HomePayload } from "@/lib/home-payload";
import { rememberPlaylistDepth, takePlaylistDepth, takeSpotifyOutcome } from "@/lib/planner-return";
import { useLocalPlanner } from "./LocalPlanner";
import { PlannerHeading } from "./PlannerHeading";
import { PlaylistRosterNotice } from "./PlaylistRosterNotice";
import { SearchableChoices } from "./SearchableChoices";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { countedNoun } from "@/lib/festival-count";
import { chosenFestival } from "@/lib/personal-calendar";
import { useLanguage, translate } from "./LanguageProvider";

const createCopy = {
  en: {
    creating: "Creating…",
    createPlaylist: "Create private Spotify playlist",
    connectSpotify: "Connect Spotify",
    playlistCreated: (tracks: number, unmatched: string[]) =>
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
    creating: "Wird erstellt…",
    createPlaylist: "Private Spotify-Playlist erstellen",
    connectSpotify: "Spotify verbinden",
    playlistCreated: (tracks: number, unmatched: string[]) =>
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
    creating: "Создание…",
    createPlaylist: "Создать приватный плейлист Spotify",
    connectSpotify: "Подключить Spotify",
    playlistCreated: (tracks: number, unmatched: string[]) =>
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
    chooseFestivals: "Choose festivals",
    findFestival: "Find a festival",
    noFestival: "No festival matches.",
    selected: (count: number) => `Selected (${count})`,
    noneSelected: "No festivals selected yet.",
    saved: "Saved",
    noneSaved: "No festivals saved yet.",
    everyFestival: "All",
    showFestivals: (count: number) => `Show all ${count} festivals`,
    choose: "Choose artists",
    findArtist: "Find an artist",
    noArtist: "No artist matches.",
    showArtists: (count: number) => `Show all ${count} artists`,
    noEdition: "No current edition",
    noArtists: "No artists listed",
    all: "Include all artists",
    favorites: "Include only favorites",
    limit:
      "Spotify accepts up to 250 artists and 50 festivals per request. Narrow the selection or export the artist list.",
  },
  de: {
    chooseFestivals: "Festivals auswählen",
    findFestival: "Festival finden",
    noFestival: "Kein Festival passt dazu.",
    selected: (count: number) => `Ausgewählt (${count})`,
    noneSelected: "Noch keine Festivals ausgewählt.",
    saved: "Gespeichert",
    noneSaved: "Noch keine Festivals gespeichert.",
    everyFestival: "Alle",
    showFestivals: (count: number) => `Alle ${count} Festivals anzeigen`,
    choose: "Künstler auswählen",
    findArtist: "Künstler finden",
    noArtist: "Kein Künstler passt dazu.",
    showArtists: (count: number) => `Alle ${count} Künstler anzeigen`,
    noEdition: "Keine aktuelle Ausgabe",
    noArtists: "Keine Künstler gelistet",
    all: "Alle Künstler auswählen",
    favorites: "Nur Lieblingskünstler auswählen",
    limit:
      "Spotify erlaubt bis zu 250 Künstler und 50 Festivals. Passe die Auswahl an oder exportiere die Liste.",
  },
  ru: {
    chooseFestivals: "Выберите фестивали",
    findFestival: "Найти фестиваль",
    noFestival: "Подходящих фестивалей нет.",
    selected: (count: number) => `Выбрано (${count})`,
    noneSelected: "Фестивали ещё не выбраны.",
    saved: "Сохранённые",
    noneSaved: "Фестивали ещё не сохранены.",
    everyFestival: "Все",
    showFestivals: (count: number) => `Показать все фестивали (${count})`,
    choose: "Выбрать артистов",
    findArtist: "Найти артиста",
    noArtist: "Подходящих артистов нет.",
    showArtists: (count: number) => `Показать всех артистов (${count})`,
    noEdition: "Нет текущего выпуска",
    noArtists: "Артисты не указаны",
    all: "Включить всех артистов",
    favorites: "Оставить только любимых",
    limit: "Лимит Spotify: 250 артистов и 50 фестивалей. Сократите выбор или экспортируйте список.",
  },
};

const depthCopy = {
  en: {
    label: "Songs per artist",
    quick: "1: quick discovery",
    preview: "Up to 4: preview",
    recent: "Up to 8: recent setlists",
    recentHelp: "Only verified songs played in the last year; missing evidence stays unresolved.",
    recentMissing:
      "No verified recent-setlist matches. Your selection is saved; export the artist list or choose another mode.",
    providerQuota:
      "The setlist provider request limit was reached. Try again later or export the artist list.",
    deep: "Up to 8: deep dive",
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
    label: "Songs pro Künstler",
    quick: "1: schnell entdecken",
    preview: "Bis zu 4: Vorschau",
    recent: "Bis zu 8: aktuelle Setlisten",
    recentHelp: "Nur bestätigte Songs aus dem letzten Jahr; fehlende Belege bleiben ungeklärt.",
    recentMissing:
      "Keine bestätigten aktuellen Setlisten-Treffer. Die Auswahl bleibt gespeichert; " +
      "exportiere die Liste oder wähle einen anderen Modus.",
    providerQuota:
      "Setlisten-Anfragelimit erreicht. Versuche es später erneut oder exportiere die Künstlerliste.",
    deep: "Bis zu 8: vertiefen",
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
    label: "Треков на артиста",
    quick: "1: знакомство",
    preview: "До 4: подборка",
    recent: "До 8: недавние сетлисты",
    recentHelp:
      "Только подтверждённые песни за последний год; без данных артист остаётся неразрешённым.",
    recentMissing:
      "Нет подтверждённых совпадений по недавним сетлистам. Выбор сохранён: " +
      "экспортируйте список или выберите другой режим.",
    providerQuota:
      "Лимит запросов сервиса сетлистов исчерпан. Попробуйте позже или экспортируйте список артистов.",
    deep: "До 8: погружение",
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
const connectHref = "/api/spotify/connect/?planner=playlist";
type SpotifyAccess = "checking" | "signin" | "disconnected" | "unavailable" | "unknown" | "ready";

export function PlaylistPage({ catalogue }: { catalogue: HomePayload }) {
  const { festivals, suggestionArtists, discoveryLineups } = useMemo(
    () => unpackHomeCatalogue(catalogue),
    [catalogue],
  );
  return (
    <PlaylistBuilder festivals={festivals} artists={suggestionArtists} lineups={discoveryLineups} />
  );
}

export function PlaylistBuilder({
  festivals,
  artists: catalogueArtists,
  lineups,
}: {
  festivals: Pick<Festival, "slug" | "name" | "editionYear" | "officialUrl" | "editionLifecycle">[];
  artists: { slug: string; name: string }[];
  lineups: DiscoveryLineups;
}) {
  const { language } = useLanguage();
  const t = createCopy[language];
  const p = useLocalPlanner();
  const copy = playlistCopy[language];
  const depthText = depthCopy[language];
  const [depth, setDepth] = useState<PlaylistDepth>("quick");
  const accessCopy = spotifyCopy[language];
  const [access, setAccess] = useState<SpotifyAccess>("checking");
  const [accessAttempt, setAccessAttempt] = useState(0);
  const [connectFailed, setConnectFailed] = useState(false);

  useEffect(() => {
    if (takeSpotifyOutcome() === "failed") setConnectFailed(true);
    const recovered = takePlaylistDepth();
    if (recovered) setDepth(recovered);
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

  const rememberDepth = () => rememberPlaylistDepth(depth);
  useEffect(() => {
    window.addEventListener("loud-weekend-google-redirect", rememberDepth);
    return () => window.removeEventListener("loud-weekend-google-redirect", rememberDepth);
  });

  function openSignIn() {
    window.dispatchEvent(new Event("loud-weekend-open-sign-in"));
  }

  const creatingPlaylist = useRef(false);
  const [playlist, setPlaylist] = useState<{
    status: "idle" | "creating" | "created" | "error";
    message?: string;
    url?: string;
    selectionKey?: string;
    unconfirmed?: boolean;
  }>({ status: "idle" });
  const creating = playlist.status === "creating";
  const selected = festivals.flatMap((festival) =>
    p.playlistFestivals.includes(festival.slug) &&
    festival.editionYear !== undefined &&
    !editionOnHiatus(festival)
      ? [{ festivalSlug: festival.slug, editionYear: festival.editionYear }]
      : [],
  );
  const selectedSlugs = selected.map(({ festivalSlug }) => festivalSlug);
  const isSaved = ({ slug, editionYear }: (typeof festivals)[number]) =>
    chosenFestival(p, slug, editionYear);
  const [view, setView] = useState<"selected" | "saved" | "all">();
  // A festival that a click has just deselected stays in the list of the selected ones.
  const [listed, setListed] = useState<string[]>([]);
  const shownView = view ?? (festivals.some(isSaved) ? "saved" : "all");
  const hasRoster = (slug: string) => !!lineups.artistSlugsByFestival[slug]?.length;
  const festivalChoices = festivals
    .filter(
      (festival) =>
        shownView === "all" ||
        (shownView === "saved"
          ? isSaved(festival)
          : selectedSlugs.includes(festival.slug) || listed.includes(festival.slug)),
    )
    .sort((a, b) => a.name.localeCompare(b.name, language))
    .map((festival) => {
      const { slug, name } = festival;
      const unavailable = editionOnHiatus(festival)
        ? translate(language, "editionHiatus")
        : festival.editionYear === undefined
          ? copy.noEdition
          : null;
      const note = unavailable ?? (hasRoster(slug) ? null : copy.noArtists);
      return {
        slug,
        name,
        label: note ? `${name} — ${note}` : name,
        disabled: creating || !!unavailable,
        checked: selectedSlugs.includes(slug),
      };
    });
  const emptyFestivals = festivals.flatMap(({ slug, name }) =>
    selectedSlugs.includes(slug) && !hasRoster(slug) ? [name] : [],
  );
  const excluded = new Set(
    presentArtistSlugs(p.playlistExcludedArtists ?? [], lineups.legacyFavoriteSlugs),
  );
  const favorites = discoveryFavoriteSlugs(p.favoriteArtists, lineups);
  const candidates = playlistLineup(selectedSlugs, lineups, catalogueArtists);
  const nameCount = new Map<string, number>();
  for (const { name } of candidates) nameCount.set(name, (nameCount.get(name) ?? 0) + 1);
  const labelled = candidates
    .map(({ slug, name }) => ({
      slug,
      name,
      label: (nameCount.get(name) ?? 0) > 1 ? `${name} (${slug})` : name,
    }))
    .sort((a, b) => a.label.localeCompare(b.label, language));
  const artists = labelled.filter(({ slug }) => !excluded.has(slug));
  const exceedsProviderLimit =
    artists.length > maxPlaylistArtists || selected.length > maxPlaylistFestivals;

  const artistSlugs = artists.map(({ slug }) => slug);
  const artistNames = artists.map(({ name }) => name).join("\n");
  const selectionKey = JSON.stringify([
    depth,
    selected.map(({ festivalSlug, editionYear }) => `${festivalSlug}:${editionYear}`).sort(),
    artistSlugs.slice().sort(),
  ]);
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
  async function createPlaylist() {
    if (
      access !== "ready" ||
      creatingPlaylist.current ||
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
      <PlannerHeading view="playlist" />
      {p.ready && (
        <div className="plannerColumns">
          <section aria-labelledby="playlist-festivals">
            <h2 id="playlist-festivals">{copy.chooseFestivals}</h2>
            <SearchableChoices
              search={copy.findFestival}
              choices={festivalChoices}
              noMatch={copy.noFestival}
              empty={shownView === "saved" ? copy.noneSaved : copy.noneSelected}
              showAll={copy.showFestivals}
              onSearch={() => setView("all")}
              onToggle={p.togglePlaylistFestival}
            >
              <div className="choices">
                <button
                  type="button"
                  aria-pressed={shownView === "selected"}
                  onClick={() => {
                    setView("selected");
                    setListed(selectedSlugs);
                  }}
                >
                  {copy.selected(selected.length)}
                </button>
                <button
                  type="button"
                  aria-pressed={shownView === "saved"}
                  onClick={() => setView("saved")}
                >
                  {copy.saved}
                </button>
                <button
                  type="button"
                  aria-pressed={shownView === "all"}
                  onClick={() => setView("all")}
                >
                  {copy.everyFestival}
                </button>
              </div>
            </SearchableChoices>
            <PlaylistRosterNotice
              language={language}
              emptyFestivals={emptyFestivals}
              candidateCount={candidates.length}
              artistCount={artists.length}
            />
            {!!candidates.length && (
              <details className="playlistArtistPicker">
                <summary>{copy.choose}</summary>
                <SearchableChoices
                  search={copy.findArtist}
                  choices={labelled.map((artist) => ({
                    ...artist,
                    disabled: creating,
                    checked: !excluded.has(artist.slug),
                  }))}
                  noMatch={copy.noArtist}
                  showAll={copy.showArtists}
                  onToggle={toggleArtist}
                >
                  <div className="choices">
                    <button type="button" disabled={creating} onClick={() => selectArtists(false)}>
                      {copy.all}
                    </button>
                    <button type="button" disabled={creating} onClick={() => selectArtists(true)}>
                      {copy.favorites}
                    </button>
                  </div>
                </SearchableChoices>
              </details>
            )}
          </section>
          <section className="plannerCard" aria-labelledby="playlist-artists">
            <h2 id="playlist-artists">
              {artists.length} {countedNoun(language, artists.length, "artist")}
            </h2>
            {!artists.length && <p>{t.playlistIntro}</p>}
            {!artists.length && visiblePlaylist?.message && (creating || playlist.unconfirmed) && (
              <p className={`playlistStatus ${visiblePlaylist.status}`} role="status">
                {visiblePlaylist.message}
              </p>
            )}
            {!!artists.length && (
              <div>
                <label>
                  {depthText.label}
                  <select
                    value={depth}
                    disabled={creating}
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
                    disabled={creating || exceedsProviderLimit || access !== "ready"}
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
                      <a className="outlineButton" href={connectHref} onClick={rememberDepth}>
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
                  <div className="choices">
                    <a
                      className="outlineButton"
                      href={`data:text/plain;charset=utf-8,${encodeURIComponent(artistNames)}`}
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
                  </div>
                </details>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

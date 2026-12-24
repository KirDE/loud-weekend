from __future__ import annotations

import json
import os
import re
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

import requests

from spotify_auth import MAX_RETRY_AFTER_SECONDS, SpotifyPaused, auth_headers, spotify_wait_seconds
from spotify_repertoire import validate_profile, select_tracks as select_repertoire_tracks
from track_policy import (
    KEYWORDS_EXCLUDE,
    MIN_TRACK_MS,
    NON_SONG_TITLE_HINTS,
    BAD_VERSION_DESCRIPTOR_HINTS,
    FEATURE_CLAUSE_RE,
    validate_track_policy,
    simplify_name,
    token_overlap,
    setlist_lookup_name,
    looks_like_tribute,
    canonical_track_key,
    is_feat_track,
    is_short_or_non_song,
    track_version_penalty,
    primary_artist_matches_query,
    accepted_credit_key,
    should_skip_track_for_artist,
    setlist_track_sort_key,
)

SETLIST_API_KEY = os.environ.get("SETLIST_API_KEY")
REPORT_DIR = Path("outputs/festival_playlists")
WORKER_STDIO = os.environ.get("FESTIVAL_WORKER_STDIO") == "1"
if not WORKER_STDIO:
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
CACHE_DIR = Path("tmp/festival_playlists_cache")
if not WORKER_STDIO:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
SETLIST_CACHE_FILE = CACHE_DIR / "setlist_cache.json"
CACHE_ONLY_SETLIST = os.environ.get("FESTIVAL_SETLIST_CACHE_ONLY") == "1"
REPORT_ONLY = os.environ.get("FESTIVAL_REPORT_ONLY") == "1"

SETLIST_HEADERS = {
    "Accept": "application/json",
    "User-Agent": "Clawdbie-Festival-Playlists/1.1",
}
if SETLIST_API_KEY:
    SETLIST_HEADERS["x-api-key"] = SETLIST_API_KEY
RATE_LIMIT_SECONDS = 1.05
SETLIST_RETRY_CODES = {429, 500, 502, 503, 504}
_last_setlist_call = 0.0

FOLLOWERS_CACHE = {}
ARTIST_SEARCH_CACHE = {}
MBID_CACHE = {}
SETLIST_CACHE = {}
TRACK_SEARCH_CACHE = {}
PERSISTENT_SETLIST_CACHE = (
    json.loads(SETLIST_CACHE_FILE.read_text(encoding="utf-8"))
    if not WORKER_STDIO and SETLIST_CACHE_FILE.exists()
    else {}
)
PERSISTENT_MBID_CACHE = {}
MBID_RE = re.compile(r"[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
RECENT_SETLIST_DAYS = 365
RECENT_SETLIST_SHOWS = 8
# Worker runs that may search one artist before a failed lookup is recorded as incomplete.
LOOKUP_ATTEMPTS = 3


@dataclass
class Festival:
    key: str
    display_name: str
    playlist_name: str
    description: str
    lineup_fn: Callable[[], tuple[list[str], list[str]]]
    existing_playlist_id: str | None = None
    aliases: dict[str, str] | None = None
    accepted_primary_names: dict[str, list[str]] | None = None
    spotify_artist_ids: dict[str, str] | None = None
    mbids: dict[str, str] | None = None
    extra_excludes: set[str] | None = None
    edition_year: int | None = None
    spotify_repertoire_profiles: dict[str, dict] | None = None
    spotify_track_policies: dict[str, dict] | None = None


def load_report_mbid_cache(report_dir: Path) -> dict[str, str]:
    cache = {}
    for path in report_dir.glob("*.json"):
        try:
            report = json.loads(path.read_text(encoding="utf-8")).get("report", [])
        except (OSError, json.JSONDecodeError):
            continue
        for entry in report:
            mbid = entry.get("mbid")
            if not mbid:
                continue
            for key in (entry.get("query_artist"), entry.get("artist")):
                if key and key not in cache:
                    cache[key] = mbid
    return cache


if not WORKER_STDIO:
    PERSISTENT_MBID_CACHE.update(load_report_mbid_cache(REPORT_DIR))


def sl_get(url, params=None, retries=4):
    require_setlist_api_key()
    global _last_setlist_call
    params = params or {}
    attempt = 0
    while True:
        elapsed = time.time() - _last_setlist_call
        if elapsed < RATE_LIMIT_SECONDS:
            time.sleep(RATE_LIMIT_SECONDS - elapsed)
        response = requests.get(url, headers=SETLIST_HEADERS, params=params, timeout=30)
        _last_setlist_call = time.time()
        if response.status_code in SETLIST_RETRY_CODES and attempt < retries:
            wait = retry_wait_seconds(response, max(5, 2**attempt))
            time.sleep(max(wait, RATE_LIMIT_SECONDS))
            attempt += 1
            continue
        response.raise_for_status()
        return response.json()


def found_or_none(request, *args, **kwargs):
    """A 404 is an answer about this one artist; every other failure still raises."""
    try:
        return request(*args, **kwargs)
    except requests.exceptions.HTTPError as exc:
        if exc.response is not None and exc.response.status_code == 404:
            return None
        raise


def require_setlist_api_key():
    if not SETLIST_API_KEY:
        raise RuntimeError(
            "SETLIST_API_KEY is required to fetch live setlist.fm data before regenerating festival playlists"
        )


def retry_wait_seconds(response, fallback: float) -> float:
    retry_after = response.headers.get("Retry-After")
    try:
        wait = float(retry_after) if retry_after else fallback
    except ValueError:
        wait = fallback
    return min(wait, MAX_RETRY_AFTER_SECONDS)


def selected_artist_keys() -> set[str]:
    selected = os.environ.get("FESTIVAL_ARTISTS", "")
    return {simplify_name(item.strip()) for item in selected.split(",") if item.strip()}


def artist_matches_selected(name: str, query_name: str, selected_keys: set[str]) -> bool:
    return simplify_name(name) in selected_keys or simplify_name(query_name) in selected_keys


def _spotify_request(method, url, *, params=None, payload=None, retries=6):
    if method != "GET":
        raise RuntimeError("Playlist discovery is read-only")
    for attempt in range(retries + 1):
        headers = auth_headers()
        if payload is not None:
            headers = {**headers, "Content-Type": "application/json"}
        try:
            response = requests.request(
                method, url, headers=headers, params=params, json=payload, timeout=30
            )
        except requests.exceptions.RequestException:
            if attempt < retries:
                time.sleep(max(5, 2**attempt))
                continue
            raise
        if response.status_code == 401 and attempt < retries:
            time.sleep(1)
            continue
        if response.status_code in {500, 502, 503, 504, 429}:
            wait = spotify_wait_seconds(response, max(10, 2**attempt))
            if attempt < retries:
                time.sleep(wait)
                continue
            else:
                # If we exhausted retries on 5xx, we might be hitting a persistent Spotify outage.
                # Just raise, it will crash the script.
                pass
        response.raise_for_status()
        return response
    response.raise_for_status()
    return response


def spotify_get(url, params=None):
    response = _spotify_request("GET", url, params=params)
    return response.json()


def should_exclude(name: str, festival: Festival) -> bool:
    policy = validate_track_policy((festival.spotify_track_policies or {}).get(name))
    if policy.get("excluded"):
        return True
    if festival.extra_excludes and name in festival.extra_excludes:
        return True
    return looks_like_tribute(name, reviewed_identity=policy.get("reviewedOriginal", False))


def search_artist_mbid(name):
    if name in MBID_CACHE:
        return MBID_CACHE[name]
    if CACHE_ONLY_SETLIST and name in PERSISTENT_MBID_CACHE:
        MBID_CACHE[name] = PERSISTENT_MBID_CACHE[name]
        return MBID_CACHE[name]
    if CACHE_ONLY_SETLIST:
        MBID_CACHE[name] = None
        return None
    data = found_or_none(
        sl_get,
        "https://api.setlist.fm/rest/1.0/search/artists",
        params={"artistName": name, "p": 1, "sort": "relevance"},
    ) or {}
    artists = data.get("artist") or []
    if isinstance(artists, dict):
        artists = [artists]
    mbid = None
    best_score = 0.0
    # Stop words and non-Latin letters leave an empty simplified name, which would equal every other one.
    name_key = simplify_name if simplify_name(name) else accepted_credit_key
    for artist in artists[:5]:
        candidate = artist.get("name") or ""
        query_tokens = simplify_name(name).split()
        candidate_tokens = simplify_name(candidate).split()
        if len(query_tokens) == 1 and query_tokens != candidate_tokens:
            continue
        score = token_overlap(name, candidate)
        if name_key(name) == name_key(candidate):
            score += 1.0
        if score > best_score:
            best_score = score
            mbid = artist.get("mbid")
    if best_score < 0.45:
        mbid = None
    MBID_CACHE[name] = mbid
    return mbid


def recent_setlists(mbid):
    if mbid in SETLIST_CACHE:
        return SETLIST_CACHE[mbid]
    if mbid in PERSISTENT_SETLIST_CACHE:
        result = PERSISTENT_SETLIST_CACHE[mbid]
        SETLIST_CACHE[mbid] = result
        return result
    if CACHE_ONLY_SETLIST:
        SETLIST_CACHE[mbid] = []
        return []
    data = found_or_none(
        sl_get, f"https://api.setlist.fm/rest/1.0/artist/{mbid}/setlists", params={"p": 1}
    ) or {}
    setlists = data.get("setlist") or []
    if isinstance(setlists, dict):
        setlists = [setlists]
    SETLIST_CACHE[mbid] = setlists
    PERSISTENT_SETLIST_CACHE[mbid] = setlists
    return setlists


def parse_setlist_date(raw: str) -> datetime | None:
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%d-%m-%Y")
    except ValueError:
        return None


def extract_recent_songs(setlists):
    """Recent shows per song. docs/selection-playlist-safeguards.md has the rule."""
    today = datetime.now(timezone.utc).date()
    oldest = today - timedelta(days=RECENT_SETLIST_DAYS)
    counts, titles, shows = {}, {}, 0
    for setlist in setlists:
        when = parse_setlist_date(setlist.get("eventDate", ""))
        if not when or not oldest <= when.date() <= today:
            continue
        shows += 1
        if shows > RECENT_SETLIST_SHOWS:
            break
        played = set()
        sets = setlist.get("sets", {}).get("set") or []
        if isinstance(sets, dict):
            sets = [sets]
        for subset in sets:
            songs = subset.get("song") or []
            if isinstance(songs, dict):
                songs = [songs]
            for song in songs:
                name = (song.get("name") or "").strip()
                key = canonical_track_key(name)
                if key and not song.get("tape"):
                    played.add(key)
                    # The shortest spelling is the title without additions such as "(Reprise)".
                    titles[key] = min(titles.get(key, name), name, key=len)
        for key in played:
            counts[key] = counts.get(key, 0) + 1
    return {titles[key]: count for key, count in counts.items()}


def spotify_search_track(artist, track, lineup_artist: str | None = None, *,
                         verified_primary_artist_id=None, accepted_primary_names=(), track_policy=None):
    cache_key = (artist, track, lineup_artist, verified_primary_artist_id, tuple(accepted_primary_names),
                 json.dumps(track_policy, sort_keys=True))
    if cache_key in TRACK_SEARCH_CACHE:
        return TRACK_SEARCH_CACHE[cache_key]
    search_artists = list(dict.fromkeys([artist, *accepted_primary_names]))
    items = []
    seen_item_ids = set()
    for search_artist in search_artists:
        data = spotify_get(
            "https://api.spotify.com/v1/search",
            {"q": f"track:{track} artist:{search_artist}", "type": "track", "limit": 8},
        )
        for item in data.get("tracks", {}).get("items", []):
            item_id = item.get("id")
            if item_id and item_id in seen_item_ids:
                continue
            if item_id:
                seen_item_ids.add(item_id)
            items.append(item)
    best = None
    best_tuple = None
    target_key = canonical_track_key(track)
    for item in items:
        skip_reason = should_skip_track_for_artist(
            artist, item, lineup_artist, verified_primary_artist_id=verified_primary_artist_id,
            accepted_primary_names=accepted_primary_names, track_policy=track_policy, own_covers=True
        )
        if skip_reason:
            continue
        title = item.get("name", "")
        title_key = canonical_track_key(title)
        # Spotify puts notes after " - ", for example "Song - Single Version".
        if target_key not in (title_key, canonical_track_key(title.rsplit(" - ", 1)[0])):
            continue
        artist_names = [a["name"] for a in item.get("artists", [])]
        match_score = 1.0 if verified_primary_artist_id else (
            max(token_overlap(name, candidate)
                for name in [artist, *accepted_primary_names] for candidate in artist_names)
            if artist_names
            else 0.0
        )
        if simplify_name(artist) in [simplify_name(candidate) for candidate in artist_names]:
            match_score += 1.0
        title_score = 1.0 if title_key == target_key else token_overlap(track, title)
        candidate_tuple = (
            match_score,
            title_score,
            not is_feat_track(item),
            -track_version_penalty(item),
            item.get("popularity", 0),
        )
        if best_tuple is None or candidate_tuple > best_tuple:
            best_tuple = candidate_tuple
            best = item
    if not best_tuple or best_tuple[0] < 0.45:
        best = None
    TRACK_SEARCH_CACHE[cache_key] = best
    return best


def spotify_get_artist_by_id(artist_id: str):
    cache_key = f"id:{artist_id}"
    if cache_key in ARTIST_SEARCH_CACHE:
        return ARTIST_SEARCH_CACHE[cache_key]
    artist = found_or_none(spotify_get, f"https://api.spotify.com/v1/artists/{artist_id}")
    ARTIST_SEARCH_CACHE[cache_key] = artist
    return artist


def spotify_search_artist(name):
    if name in ARTIST_SEARCH_CACHE:
        return ARTIST_SEARCH_CACHE[name]
    data = spotify_get(
        "https://api.spotify.com/v1/search", {"q": name, "type": "artist", "limit": 5}
    )
    items = list(data.get("artists", {}).get("items", []))
    if not any(accepted_credit_key(item.get("name", "")) == accepted_credit_key(name) for item in items):
        # A popular partial-name match can hide an exact act beyond the first
        # generic search page. One bounded fielded search is not an identity pin.
        escaped = name.replace("\\", "\\\\").replace('"', '\\"')
        exact = spotify_get(
            "https://api.spotify.com/v1/search",
            {"q": f'artist:"{escaped}"', "type": "artist", "limit": 10},
        )
        items.extend(exact.get("artists", {}).get("items", []))
    best = None
    best_score = 0.0
    for item in items:
        candidate = item.get("name", "")
        exact_credit = accepted_credit_key(name) == accepted_credit_key(candidate)
        if not exact_credit and not primary_artist_matches_query(name, {"artists": [{"name": candidate}]}):
            continue
        score = token_overlap(name, candidate)
        if exact_credit:
            score += 2.0
        elif simplify_name(name) == simplify_name(candidate):
            score += 1.0
        if score > best_score:
            best_score = score
            best = item
    if best_score < 0.45:
        best = None
    ARTIST_SEARCH_CACHE[name] = best
    return best


def spotify_top_tracks(name, limit=8, artist_id: str | None = None):
    artist = spotify_get_artist_by_id(artist_id) if artist_id else spotify_search_artist(name)
    if not artist:
        return None, []
    data = spotify_get(
        f"https://api.spotify.com/v1/artists/{artist['id']}/top-tracks", {"market": "DE"}
    )
    tracks = [track for track in data.get("tracks", []) if not is_short_or_non_song(track)]
    tracks.sort(
        key=lambda t: (
            is_feat_track(t),
            track_version_penalty(t),
            -t.get("popularity", 0),
            -int(simplify_name(t["artists"][0]["name"]) == simplify_name(name)),
            t.get("name", ""),
        )
    )
    return artist, tracks[:limit]


def get_followers(artist_name, artist_id: str | None = None):
    cache_key = artist_id or artist_name
    if cache_key in FOLLOWERS_CACHE:
        return FOLLOWERS_CACHE[cache_key]
    artist = (
        spotify_get_artist_by_id(artist_id) if artist_id else spotify_search_artist(artist_name)
    )
    followers = (artist or {}).get("followers", {}).get("total", 0)
    FOLLOWERS_CACHE[cache_key] = followers
    return followers
    followers = (artist or {}).get("followers", {}).get("total", 0)
    FOLLOWERS_CACHE[artist_name] = followers
    return followers


def explain_track_choice(track: dict, source: str, artist: str, trigger: str) -> dict:
    return {
        "name": track["name"],
        "artist": track["artists"][0]["name"],
        "duration_ms": track.get("duration_ms"),
        "popularity": track.get("popularity"),
        "source": source,
        "trigger": trigger,
        "version_penalty": track_version_penalty(track),
    }


def build_playlist(
    festival: Festival,
    user_id: str,
    *,
    persist_report=True,
    discovery_checkpoint=None,
    discovery_budget=None,
    discovery_progress=None,
):
    """`discovery_progress` receives the checkpoint to continue from after `SpotifyPaused`."""
    import time

    started = time.monotonic()
    if discovery_budget is not None and (
        persist_report or not REPORT_ONLY or discovery_budget <= 0
    ):
        raise ValueError("Discovery checkpoints require bounded report-only mode")
    progress = discovery_checkpoint or {}

    def expired():
        return discovery_budget is not None and time.monotonic() - started >= discovery_budget

    def checkpoint():
        return {
            "discoveryCheckpoint": {
                "followers": followers,
                "report": report,
                "uris": playlist_uris,
                "songKeys": sorted(seen_song_keys),
                "failedLookups": failed_lookups,
            }
        }

    def save_progress():
        # Before each artist: the songs of an artist that stays unfinished must not count as used.
        if discovery_progress is not None:
            discovery_progress.update(checkpoint())

    artists_raw, headliners = festival.lineup_fn()
    aliases = festival.aliases or {}
    spotify_artist_ids = festival.spotify_artist_ids or {}
    repertoire_profiles = festival.spotify_repertoire_profiles or {}
    artists = [a for a in artists_raw if not should_exclude(a, festival)]
    selected_keys = selected_artist_keys()
    if selected_keys:
        if not REPORT_ONLY:
            raise RuntimeError("FESTIVAL_ARTISTS can only be used with FESTIVAL_REPORT_ONLY=1")
        artists = [
            a for a in artists if artist_matches_selected(a, aliases.get(a, a), selected_keys)
        ]
    if not artists:
        raise RuntimeError(f"{festival.key}: lineup is empty; refusing to overwrite playlist")
    fast_sort = os.environ.get("FESTIVAL_FAST_SORT") == "1"
    followers = dict(progress.get("followers", {}))
    report = list(progress.get("report", []))
    playlist_uris = list(progress.get("uris", []))
    seen_song_keys = set(progress.get("songKeys", []))
    failed_lookups = dict(progress.get("failedLookups", {}))
    if not fast_sort:
        for artist in artists:
            if artist in followers:
                continue
            if expired():
                return checkpoint()
            save_progress()
            query = aliases.get(artist, artist)
            followers[artist] = (
                0
                if artist in repertoire_profiles
                else get_followers(query, spotify_artist_ids.get(artist))
            )
    ordered_artists = [a for a in headliners if a in artists]
    rest = [a for a in artists if a not in ordered_artists]
    if not fast_sort:
        rest.sort(key=lambda a: followers.get(aliases.get(a, a), followers.get(a, 0)), reverse=True)
    ordered_artists.extend(rest)

    seen_uris = set(playlist_uris)
    completed = [row["artist"] for row in report]
    if completed != ordered_artists[: len(completed)]:
        raise ValueError("Invalid discovery checkpoint prefix")
    for artist in ordered_artists[len(completed) :]:
        if expired():
            return checkpoint()
        save_progress()
        query_artist = aliases.get(artist, artist)
        setlist_artist = setlist_lookup_name(query_artist)
        spotify_artist_id = spotify_artist_ids.get(artist)
        track_policy = (festival.spotify_track_policies or {}).get(artist)
        accepted_names = tuple((festival.accepted_primary_names or {}).get(artist, []))
        selected = []
        source = "spotify-fallback"
        mbid = (festival.mbids or {}).get(artist)
        errors = []
        choice_log = []
        profile = repertoire_profiles.get(artist)
        if profile is not None:
            validate_profile(profile)
            setlist_artist = profile["setlistArtist"]
            source = "spotify-repertoire"
            song_counts = {}
            mbid = None  # The verified ID belongs to the lineup act, not to the reviewed set list act.
            try:
                mbid = search_artist_mbid(setlist_artist)
                if mbid:
                    song_counts = extract_recent_songs(recent_setlists(mbid))
            except Exception:
                errors.append("repertoire setlist unavailable; reviewed releases used")
            selected, choice_log = select_repertoire_tracks(
                profile,
                song_counts,
                spotify_get,
                canonical_track_key,
                lambda t: bool(should_skip_track_for_artist(
                    query_artist, t, verified_primary_artist_id=(t.get("artists") or [{}])[0].get("id", ""),
                    track_policy=track_policy
                )),
                track_version_penalty,
                seen_uris,
                seen_song_keys,
            )
            if not selected:
                raise RuntimeError("Reviewed repertoire produced no eligible tracks")
        else:
            try:
                if not mbid:
                    mbid = search_artist_mbid(setlist_artist)
                if mbid:
                    recent_song_counts = extract_recent_songs(recent_setlists(mbid))
                    if recent_song_counts:
                        source = "setlist.fm"
                        matched_tracks = []
                        for song, play_count in sorted(
                            recent_song_counts.items(), key=lambda item: (-item[1], item[0].lower())
                        ):
                            track = spotify_search_track(
                                setlist_artist, song, artist, verified_primary_artist_id=spotify_artist_id,
                                accepted_primary_names=accepted_names, track_policy=track_policy
                            )
                            if not track:
                                choice_log.append(
                                    {
                                        "source": "setlist.fm",
                                        "trigger": song,
                                        "skip": "no_spotify_match",
                                    }
                                )
                                continue
                            skip_reason = should_skip_track_for_artist(
                                query_artist, track, artist, verified_primary_artist_id=spotify_artist_id,
                                accepted_primary_names=accepted_names, track_policy=track_policy, own_covers=True
                            )
                            if skip_reason:
                                choice_log.append(
                                    {
                                        "source": "setlist.fm",
                                        "trigger": song,
                                        "skip": skip_reason,
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            matched_tracks.append(
                                (track.get("popularity", 0), play_count, song, track)
                            )
                        matched_tracks.sort(key=setlist_track_sort_key)
                        for _, play_count, song, track in matched_tracks:
                            song_key = canonical_track_key(track["name"])
                            if song_key in seen_song_keys:
                                choice_log.append(
                                    {
                                        "source": "setlist.fm",
                                        "trigger": song,
                                        "skip": "duplicate_song_key",
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            if track["uri"] in seen_uris:
                                choice_log.append(
                                    {
                                        "source": "setlist.fm",
                                        "trigger": song,
                                        "skip": "duplicate_uri",
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            seen_uris.add(track["uri"])
                            seen_song_keys.add(song_key)
                            selected.append(track)
                            info = explain_track_choice(track, "setlist.fm", artist, song)
                            info["recent_setlist_plays"] = play_count
                            choice_log.append(info)
                            if len(selected) >= 5:
                                break
            except SpotifyPaused:
                raise
            except Exception as exc:
                errors.append(f"setlist lookup failed: {exc}")

            if len(selected) < 5:
                fallback_names = (
                    [query_artist] if spotify_artist_id
                    else list(dict.fromkeys([query_artist, artist, *accepted_names]))
                )
                for fallback_name in fallback_names:
                    try:
                        found, tracks = spotify_top_tracks(
                            fallback_name, 10, artist_id=spotify_artist_id
                        )
                        if spotify_artist_id and found is None:
                            choice_log.append(
                                {
                                    "source": "spotify-fallback",
                                    "trigger": fallback_name,
                                    "skip": "provider_artist_not_found",
                                }
                            )
                        for track in tracks:
                            artist_names = [a["name"] for a in track.get("artists", [])]
                            if not spotify_artist_id and (
                                max(
                                    token_overlap(name, candidate)
                                    for name in [query_artist, *accepted_names]
                                    for candidate in artist_names
                                )
                                < 0.45
                            ):
                                choice_log.append(
                                    {
                                        "source": "spotify-fallback",
                                        "trigger": fallback_name,
                                        "skip": "artist_mismatch",
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            skip_reason = should_skip_track_for_artist(
                                query_artist, track, artist, verified_primary_artist_id=spotify_artist_id,
                                accepted_primary_names=accepted_names, track_policy=track_policy, own_covers=True
                            )
                            if skip_reason:
                                choice_log.append(
                                    {
                                        "source": "spotify-fallback",
                                        "trigger": fallback_name,
                                        "skip": skip_reason,
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            song_key = canonical_track_key(track["name"])
                            if song_key in seen_song_keys:
                                choice_log.append(
                                    {
                                        "source": "spotify-fallback",
                                        "trigger": fallback_name,
                                        "skip": "duplicate_song_key",
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            if track["uri"] in seen_uris:
                                choice_log.append(
                                    {
                                        "source": "spotify-fallback",
                                        "trigger": fallback_name,
                                        "skip": "duplicate_uri",
                                        "matched": track["name"],
                                    }
                                )
                                continue
                            seen_uris.add(track["uri"])
                            seen_song_keys.add(song_key)
                            selected.append(track)
                            choice_log.append(
                                explain_track_choice(
                                    track, "spotify-fallback", artist, fallback_name
                                )
                            )
                            if len(selected) >= 5:
                                break
                    except SpotifyPaused:
                        raise
                    except Exception as exc:
                        errors.append(f"spotify fallback failed for {fallback_name}: {exc}")
                    if len(selected) >= 5:
                        break
        if errors and not selected and discovery_budget is not None:
            # The plan is frozen once complete, so give this artist another run before it stays empty.
            failed_lookups[artist] = failed_lookups.get(artist, 0) + 1
            if failed_lookups[artist] < LOOKUP_ATTEMPTS:
                return checkpoint()
        final_tracks = selected[:5]
        playlist_uris.extend(track["uri"] for track in final_tracks)
        report.append(
            {
                "artist": artist,
                "query_artist": query_artist,
                "accepted_primary_names": list(accepted_names),
                "followers": None if profile else followers.get(artist, 0),
                **({"repertoire_profile": profile["key"]} if profile else {}),
                "source": source,
                "count": len(final_tracks),
                "headliner": artist in headliners,
                "tracks": [
                    f"{track['artists'][0]['name']} - {track['name']}" for track in final_tracks
                ],
                "mbid": mbid,
                "errors": errors,
                "choice_log": choice_log,
            }
        )
        print(f"[{festival.key}] {artist}: {len(final_tracks)} tracks")

    # Discovery never writes to a provider; apply is owned by the fenced worker.
    playlist_id = festival.existing_playlist_id or f"{festival.key}-report-only"
    playlist_url = (
        f"https://open.spotify.com/playlist/{playlist_id}" if festival.existing_playlist_id else ""
    )

    output = {
        "slug": festival.key,
        "edition_year": festival.edition_year,
        "festival": festival.display_name,
        "playlist_name": festival.playlist_name,
        "playlist_id": playlist_id,
        "playlist_url": playlist_url,
        "track_count": len(playlist_uris),
        "track_uris": playlist_uris,
        "artists_count": len(ordered_artists),
        "headliners": headliners,
        "report": report,
    }
    if not persist_report:
        return output
    report_path = REPORT_DIR / f"{festival.key}.json"
    if REPORT_ONLY and not playlist_uris and report_path.exists():
        existing = json.loads(report_path.read_text(encoding="utf-8"))
        if existing.get("track_count", 0) > 0:
            raise RuntimeError(
                f"refusing to overwrite non-empty report with zero tracks: {report_path}"
            )
    if REPORT_ONLY and selected_keys and report_path.exists():
        existing = json.loads(report_path.read_text(encoding="utf-8"))
        updated = {simplify_name(entry["artist"]): entry for entry in report}
        merged_report = []
        seen = set()
        for entry in existing.get("report", []):
            key = simplify_name(entry.get("artist", ""))
            if key in updated:
                merged_report.append(updated[key])
                seen.add(key)
            else:
                merged_report.append(entry)
        for entry in report:
            key = simplify_name(entry["artist"])
            if key not in seen:
                merged_report.append(entry)
        existing["report"] = merged_report
        existing["track_count"] = sum(
            entry.get("count", len(entry.get("tracks", []))) for entry in merged_report
        )
        existing["artists_count"] = len(merged_report)
        output = existing
    report_path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    SETLIST_CACHE_FILE.write_text(
        json.dumps(PERSISTENT_SETLIST_CACHE, ensure_ascii=False), encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "festival": festival.key,
                "playlist_url": output["playlist_url"],
                "track_count": output["track_count"],
                "artists_count": output["artists_count"],
            }
        )
    )


def load_canonical_festivals(path: Path | None = None) -> tuple[int, list[Festival], list[dict]]:
    path = path or Path(os.environ.get("FESTIVAL_CATALOG", "tmp/festival-playlist-catalog.json"))
    catalog = json.loads(path.read_text(encoding="utf-8"))
    return parse_canonical_festivals(catalog)


def parse_canonical_festivals(catalog):
    season = int(catalog["season"])
    expected = int(os.environ.get("FESTIVAL_SEASON", season))
    if expected != season:
        raise RuntimeError(
            f"edition mismatch: requested {expected}, canonical catalog is {season}; no playlists mutated"
        )
    festivals, skipped = [], []
    seen_slugs = set()
    for entry in catalog["festivals"]:
        slug = entry["slug"]
        if slug in seen_slugs:
            raise RuntimeError(f"duplicate festival slug in canonical catalog: {slug}")
        seen_slugs.add(slug)
        if int(entry.get("editionYear") or 0) != season:
            raise RuntimeError(
                f"edition mismatch for {slug}: {entry.get('editionYear')} != {season}; no playlists mutated"
            )
        artists = list(dict.fromkeys([*entry.get("headliners", []), *entry.get("artists", [])]))
        policies = entry.get("spotifyTrackPolicies", {})
        if not isinstance(policies, dict) or any(name not in artists for name in policies):
            raise ValueError("Track policy must name a lineup act")
        for policy in policies.values():
            validate_track_policy(policy)
        eligible = [artist for artist in artists if artist and not (
            policies.get(artist, {}).get("excluded") or looks_like_tribute(
                artist, reviewed_identity=policies.get(artist, {}).get("reviewedOriginal", False)
            )
        )]
        if not eligible:
            skipped.append({"slug": slug, "edition_year": season, "reason": "empty_lineup"})
            continue
        headliners = [artist for artist in entry.get("headliners", []) if artist in eligible]
        profiles = entry.get("spotifyRepertoireProfiles", {})
        if not isinstance(profiles, dict) or any(name not in eligible for name in profiles):
            raise ValueError("Repertoire profile must name one eligible lineup act")
        for profile in profiles.values():
            validate_profile(profile)
        mbids = entry.get("setlistMbids", {})
        if not isinstance(mbids, dict) or any(
            name not in artists or not MBID_RE.fullmatch(str(mbid)) for name, mbid in mbids.items()
        ):
            raise ValueError("MusicBrainz ID must be a UUID and name a lineup act")

        festivals.append(
            Festival(
                key=slug,
                display_name=f"{entry['name']} {season}",
                playlist_name=f"{entry['name']} {season}: Festival Crash Course",
                description=f"Current {season} lineup from Loud Weekend.",
                lineup_fn=lambda artists=eligible, headliners=headliners: (artists, headliners),
                edition_year=season,
                spotify_repertoire_profiles=profiles,
                spotify_track_policies=policies,
                aliases=entry.get("aliases", {}),
                accepted_primary_names=entry.get("acceptedPrimaryNames", {}),
                spotify_artist_ids=entry.get("spotifyArtistIds", {}),
                mbids=mbids,
                existing_playlist_id=(entry.get("playlistUrl") or "").rstrip("/").split("/")[-1]
                or None,
            )
        )
    return season, festivals, skipped

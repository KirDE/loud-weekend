import json
import os
import sys
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
os.environ["FESTIVAL_WORKER_STDIO"] = "1"
os.environ["FESTIVAL_REPORT_ONLY"] = "1"
import apply_playlist_plan as apply
import festival_playlists as p
import playlist_worker_rpc as rpc
import spotify_auth

IDS = {"Alpha": "A" * 22, "Bravo": "B" * 22}


def reply(body, status=200, headers=None):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(body).encode()
    response.headers.update(headers or {})
    response.url = "https://provider.test/"
    return response


def track(artist, name):
    return {
        "uri": f"spotify:track:{artist}-{name}",
        "name": name,
        "artists": [{"name": artist, "id": IDS[artist]}],
        "duration_ms": 180000,
    }


class SpotifyPauseTests(unittest.TestCase):
    def setUp(self):
        self.refusals = {}  # Part of a URL: the Retry-After values of its next answers.
        self.requests = []
        self.sleeps = []
        self.elapsed = 0

    def spotify(self, method, url, params=None, **kwargs):
        self.requests.append(url)
        for part, waits in self.refusals.items():
            if part in url and waits:
                return reply({}, 429, {"Retry-After": waits.pop(0)})
        if url.endswith("/search"):
            return reply({"tracks": {"items": [track("Bravo", "Opener")]}})
        name = next(name for name, artist_id in IDS.items() if artist_id in url)
        if url.endswith("/top-tracks"):
            return reply({"tracks": [track(name, "Song by " + name)]})
        return reply({"id": IDS[name], "name": name, "followers": {"total": 5}})

    def setlists(self, url, params=None, **kwargs):
        if "/search/artists" in url:
            return reply({"artist": [{"name": params["artistName"], "mbid": params["artistName"]}]})
        songs = [{"name": "Opener"}] if "/Bravo/" in url else []
        today = datetime.now(timezone.utc).strftime("%d-%m-%Y")
        return reply({"setlist": [{"eventDate": today, "sets": {"set": [{"song": songs}]}}]})

    def run_job(self, operation, value, *extra):
        """One worker run is a new process, so every in-memory cache starts empty."""
        for cache in (p.FOLLOWERS_CACHE, p.ARTIST_SEARCH_CACHE, p.MBID_CACHE, p.SETLIST_CACHE,
                      p.PERSISTENT_SETLIST_CACHE, p.TRACK_SEARCH_CACHE):
            cache.clear()
        self.requests.clear()
        self.sleeps.clear()
        patches = [
            patch.object(p, "WORKER_STDIO", True),
            patch.object(p, "REPORT_ONLY", True),
            patch.object(p, "CACHE_ONLY_SETLIST", False),
            patch.object(p, "SETLIST_API_KEY", "synthetic"),
            patch.object(p, "auth_headers", return_value={}),
            patch.object(apply, "auth_headers", return_value={}),
            patch.object(apply.subprocess, "run"),
            patch.object(spotify_auth, "RUN_STARTED", time.monotonic() - self.elapsed, create=True),
            patch.object(requests, "request", side_effect=self.spotify),
            patch.object(requests, "get", side_effect=self.setlists),
            patch("time.sleep", side_effect=self.sleeps.append),
            patch("builtins.print"),
            patch.dict(os.environ, {
                "FESTIVAL_ARTISTS": "", "FESTIVAL_FAST_SORT": "",
                "PLAYLIST_GUARD_NODE": "node", "PLAYLIST_GUARD_SCRIPT": "guard.ts",
            }),
            *extra,
        ]
        for item in patches:
            item.start()
        try:
            return rpc.execute(operation, value)
        finally:
            for item in reversed(patches):
                item.stop()

    def discover(self, checkpoint=None, *extra):
        festival = {
            "slug": "synthetic", "name": "Synthetic", "editionYear": 2027, "playlistUrl": "",
            "headliners": [], "artists": list(IDS), "spotifyArtistIds": IDS,
        }
        value = {"season": 2027, "festivals": [festival]}
        if checkpoint:
            # The checkpoint survives its JSON round trip through PostgreSQL.
            value["discoveryCheckpoint"] = json.loads(json.dumps(checkpoint))
        return self.run_job("discover-spotify", value, *extra)

    def test_long_wait_ends_the_discovery_and_keeps_the_finished_artists(self):
        healthy = self.discover()
        self.assertEqual(healthy["track_uris"], [
            "spotify:track:Alpha-Song by Alpha",
            "spotify:track:Bravo-Opener",
            "spotify:track:Bravo-Song by Bravo",
        ])
        # Followers, setlist song search and top tracks: before, between and after found songs.
        for part, finished in ((IDS["Bravo"], []), ("/search", ["Alpha"]), (IDS["Bravo"] + "/top", ["Alpha"])):
            with self.subTest(refused=part):
                self.refusals = {part: ["7200"]}
                result = self.discover()
                self.assertLess(max(self.sleeps, default=0), 60)
                self.assertIn(part, self.requests[-1])  # Nothing is sent after the refusal.
                self.assertEqual(result["retryAfterSeconds"], 7200)
                checkpoint = result["discoveryCheckpoint"]
                self.assertEqual([row["artist"] for row in checkpoint["report"]], finished)
                self.assertEqual(checkpoint["failedLookups"], {})
                self.assertEqual(self.discover(checkpoint), healthy)

    def test_short_wait_is_done_inside_the_run(self):
        healthy = self.discover()
        self.refusals = {"/top-tracks": ["30", "60"]}
        self.assertEqual(self.discover(), healthy)
        self.assertEqual([seconds for seconds in self.sleeps if seconds >= 10], [30, 60])

    def test_long_wait_after_repeated_short_ones_is_not_lost(self):
        self.refusals = {"/top-tracks": ["1"] * 6 + ["7200"]}
        self.assertEqual(self.discover()["retryAfterSeconds"], 7200)
        self.assertEqual(self.refusals, {"/top-tracks": []})

    def test_short_wait_that_passes_the_time_limit_of_the_run_ends_it(self):
        self.elapsed = 460
        self.refusals = {"/top-tracks": ["30"]}
        self.assertEqual(self.discover()["retryAfterSeconds"], 30)
        self.assertNotIn(30, self.sleeps)

    def test_long_wait_of_the_token_endpoint_ends_the_run(self):
        posts = []

        def token(url, **kwargs):
            posts.append(url)
            return reply({}, 429, {"Retry-After": "7200"})

        result = self.discover(
            None,
            patch.object(p, "auth_headers", spotify_auth.auth_headers),
            patch.object(spotify_auth, "CLIENT_ID", "synthetic"),
            patch.object(spotify_auth, "CLIENT_SECRET", "synthetic"),
            patch.object(spotify_auth, "_WORKER_TOKENS", {"refresh_token": "synthetic"}),
            patch.object(requests, "post", side_effect=token),
        )
        self.assertEqual(result["retryAfterSeconds"], 7200)
        self.assertEqual((len(posts), self.requests, self.sleeps), (1, [], []))

    def test_long_wait_ends_the_update_of_a_playlist(self):
        playlist = "p" * 22
        self.refusals = {playlist: ["7200"]}
        result = self.run_job("apply-spotify", {
            "playlist_id": playlist,
            "playlist_url": "https://open.spotify.com/playlist/" + playlist,
            "track_uris": ["spotify:track:" + "t" * 22],
            "track_count": 1,
        })
        self.assertEqual(result, {"retryAfterSeconds": 7200})
        self.assertEqual(len(self.requests), 1)


if __name__ == "__main__":
    unittest.main()

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
os.environ["FESTIVAL_WORKER_STDIO"] = "1"
os.environ["FESTIVAL_REPORT_ONLY"] = "1"
import festival_playlists as p

IDS = {"Alpha": "A" * 22, "Bravo": "B" * 22}


def reply(status, body=None):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(body or {}).encode()
    response.url = "https://provider.test/"
    return response


class DiscoveryGapTests(unittest.TestCase):
    def setUp(self):
        self.failures = {}
        self.searches = []

    def provider(self, method, url, params=None, **kwargs):
        for part, failure in self.failures.items():
            if part in url:
                if isinstance(failure, Exception):
                    raise failure
                return reply(failure)
        if "setlist.fm" in url:
            return reply(200, {"artist": []})
        if url.endswith("/search"):
            self.searches.append(params)
            return reply(200, {"tracks": {"items": []}, "artists": {"items": []}})
        name = next(name for name, artist_id in IDS.items() if artist_id in url)
        if url.endswith("/top-tracks"):
            return reply(200, {"tracks": [{
                "uri": "spotify:track:" + name,
                "name": "Song by " + name,
                "artists": [{"name": name, "id": IDS[name]}],
                "duration_ms": 180000,
            }]})
        return reply(200, {"id": IDS[name], "name": name, "followers": {"total": 5}})

    def tick(self, checkpoint=None):
        """One worker run is a new process, so every in-memory cache starts empty."""
        festival = p.Festival(
            key="test", display_name="Test", playlist_name="Test 2027", description="",
            lineup_fn=lambda: (list(IDS), []), spotify_artist_ids=IDS,
        )
        for cache in (p.FOLLOWERS_CACHE, p.ARTIST_SEARCH_CACHE, p.MBID_CACHE):
            cache.clear()
        with (
            patch.object(p, "REPORT_ONLY", True),
            patch.object(p, "CACHE_ONLY_SETLIST", False),
            patch.object(p, "SETLIST_API_KEY", "synthetic"),
            patch.object(p, "auth_headers", return_value={}),
            patch.object(requests, "request", side_effect=self.provider),
            patch.object(requests, "get", side_effect=lambda url, **kw: self.provider("GET", url, **kw)),
            patch("time.sleep"),
            patch("builtins.print"),
            patch.dict(os.environ, {"FESTIVAL_ARTISTS": "", "FESTIVAL_FAST_SORT": ""}),
        ):
            return p.build_playlist(
                festival, "", persist_report=False, discovery_checkpoint=checkpoint, discovery_budget=120
            )

    def test_provider_error_is_retried_on_the_next_tick_instead_of_dropping_the_artist(self):
        healthy = self.tick()
        self.assertEqual(healthy["track_uris"], ["spotify:track:Alpha", "spotify:track:Bravo"])
        for failure in (429, 503, requests.exceptions.ConnectionError("offline")):
            with self.subTest(failure=failure):
                self.failures = {IDS["Bravo"] + "/top-tracks": failure}
                result = self.tick()
                self.assertIn("discoveryCheckpoint", result)
                # The checkpoint survives its JSON round trip through PostgreSQL.
                checkpoint = json.loads(json.dumps(result["discoveryCheckpoint"]))
                self.assertEqual([row["artist"] for row in checkpoint["report"]], ["Alpha"])
                self.failures = {}
                self.assertEqual(self.tick(checkpoint), healthy)

    def test_artist_that_keeps_failing_does_not_block_the_festival(self):
        self.failures = {IDS["Alpha"] + "/top-tracks": 503}
        checkpoint = None
        for _ in range(2):
            checkpoint = self.tick(checkpoint)["discoveryCheckpoint"]
            self.assertEqual(checkpoint["report"], [])
        result = self.tick(checkpoint)
        self.assertEqual(result["track_uris"], ["spotify:track:Bravo"])
        self.assertEqual([row["count"] for row in result["report"]], [0, 1])
        self.assertTrue(result["report"][0]["errors"])

    def test_empty_setlist_search_is_an_answer_not_a_failed_lookup(self):
        self.failures = {"/search/artists": 404}
        result = self.tick()
        self.assertEqual(result["track_count"], 2)
        self.assertEqual([row["errors"] for row in result["report"]], [[], []])

    def test_removed_artist_id_affects_only_that_artist(self):
        self.failures = {IDS["Bravo"]: 404}
        result = self.tick()
        self.assertEqual(result["track_uris"], ["spotify:track:Alpha"])
        removed = result["report"][1]
        self.assertEqual((removed["artist"], removed["followers"], removed["count"]), ("Bravo", 0, 0))
        self.assertEqual(removed["errors"], [])
        self.assertEqual([row["skip"] for row in removed["choice_log"]], ["provider_artist_not_found"])
        self.assertEqual(self.searches, [])

    def test_other_errors_for_an_artist_id_stop_the_first_follower_reading(self):
        for status in (401, 403, 429, 503):
            with self.subTest(status=status):
                self.failures = {IDS["Bravo"]: status}
                with self.assertRaises(requests.exceptions.HTTPError):
                    self.tick()

    def test_same_errors_count_as_a_failed_lookup_once_followers_are_saved(self):
        for status in (401, 403, 429, 503):
            with self.subTest(status=status):
                self.failures = {IDS["Bravo"]: status}
                checkpoint = {"followers": {"Alpha": 5, "Bravo": 5}}
                for attempt in (1, 2):
                    checkpoint = self.tick(checkpoint)["discoveryCheckpoint"]
                    self.assertEqual(checkpoint["failedLookups"], {"Bravo": attempt})
                result = self.tick(checkpoint)
                self.assertEqual(result["track_uris"], ["spotify:track:Alpha"])
                self.assertTrue(result["report"][1]["errors"])


if __name__ == "__main__":
    unittest.main()

import json
import os
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
os.environ["FESTIVAL_WORKER_STDIO"] = "1"
os.environ["FESTIVAL_REPORT_ONLY"] = "1"
import festival_playlists as p

# tests/recent-setlists.test.mjs checks the personal playlists with the same file.
RULE = json.loads((Path(__file__).parent / "fixtures/recent-songs.json").read_text(encoding="utf-8"))
BAND = "B" * 22


def show(date, *songs):
    return {"eventDate": date, "sets": {"set": [{"song": [{"name": song} for song in songs]}]}}


class RecentSongTests(unittest.TestCase):
    def setUp(self):
        clock = patch.object(p, "datetime", wraps=datetime)
        clock.start().now.return_value = datetime.fromisoformat(RULE["today"] + "T12:00:00+00:00")
        self.addCleanup(clock.stop)

    def test_festival_playlists_count_recent_songs_by_the_shared_rule(self):
        self.assertEqual(p.extract_recent_songs(RULE["setlist"]), RULE["festival"])

    def test_spellings_of_one_song_share_their_shows(self):
        shows = [show("03-12-2026", "Hit (Acoustic)", "Hit"), show("02-12-2026", "Hit (Reprise)")]
        self.assertEqual(p.extract_recent_songs(shows), {"Hit": 2})

    def test_future_shows_do_not_use_up_the_eight_latest_shows(self):
        shows = [show("11-12-2026", "Future")] * 8 + [show("01-12-2026", "Hit")] * 8 + [show("30-11-2026", "Ninth")]
        with (
            patch.object(p, "sl_get", return_value={"setlist": shows}),
            patch.object(p, "CACHE_ONLY_SETLIST", False),
            patch.dict(p.SETLIST_CACHE, clear=True),
            patch.dict(p.PERSISTENT_SETLIST_CACHE, clear=True),
        ):
            self.assertEqual(p.extract_recent_songs(p.recent_setlists("synthetic")), {"Hit": 8})

    def playlist(self, setlists, answers):
        """`answers` holds what differs in the track that Spotify returns for a searched song."""
        def spotify(url, params=None):
            if url.endswith("/top-tracks"):
                return {"tracks": []}
            if not url.endswith("/search"):
                return {"id": BAND, "name": "Band"}
            title = params["q"].removeprefix("track:").removesuffix(" artist:Band")
            track = {"uri": title, "name": title, "artists": [{"id": BAND, "name": "Band"}], "duration_ms": 180000}
            return {"tracks": {"items": [{**track, **answers.get(title, {})}]}}

        festival = p.Festival(
            key="test", display_name="Test", playlist_name="Test", description="",
            lineup_fn=lambda: (["Band"], []), spotify_artist_ids={"Band": BAND}, mbids={"Band": "synthetic"},
        )
        with (
            patch.object(p, "recent_setlists", return_value=setlists),
            patch.object(p, "spotify_get", side_effect=spotify),
            patch.dict(p.TRACK_SEARCH_CACHE, clear=True),
            patch.dict(p.ARTIST_SEARCH_CACHE, clear=True),
            patch.dict(p.FOLLOWERS_CACHE, clear=True),
            patch.dict(os.environ, {"FESTIVAL_ARTISTS": "", "FESTIVAL_FAST_SORT": ""}),
        ):
            return p.build_playlist(festival, "", persist_report=False)["track_uris"]

    def test_only_a_cover_that_the_band_recorded_gets_a_place(self):
        answers = {
            "Old Anthem": {"name": "Old Anthem (Other Band Cover)"},
            "Rare Anthem": {"artists": [{"id": "O" * 22, "name": "Other Band"}]},
        }
        self.assertEqual(self.playlist(RULE["setlist"], answers), ["Hit", "Jam", "Old Anthem"])

    def test_an_unrecorded_cover_leaves_its_place_to_the_next_played_song(self):
        songs = [f"Song {number}" for number in range(1, 6)]
        shows = [show("03-12-2026", "Rare Anthem", *songs), show("02-12-2026", "Rare Anthem")]
        answers = {"Rare Anthem": {"uri": "Unrelated", "name": "Completely Different"}}
        self.assertEqual(self.playlist(shows, answers), songs)


if __name__ == "__main__":
    unittest.main()

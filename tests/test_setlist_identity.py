import os
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
os.environ["FESTIVAL_WORKER_STDIO"] = "1"
os.environ["FESTIVAL_REPORT_ONLY"] = "1"
import festival_playlists as p

VERIFIED = "11111111-2222-4333-8444-555555555555"
NAMESAKE = "99999999-8888-4777-8666-555555555555"
CACHES = ("MBID_CACHE", "SETLIST_CACHE", "PERSISTENT_SETLIST_CACHE", "TRACK_SEARCH_CACHE",
          "ARTIST_SEARCH_CACHE", "FOLLOWERS_CACHE")


def parse(artists=("Ghost",), **identities):
    entry = {"slug": "synthetic", "name": "Synthetic", "editionYear": 2027, "artists": artists, **identities}
    return p.parse_canonical_festivals({"season": 2027, "festivals": [entry]})[1][0]


def track(title):
    return {"uri": title, "name": title, "artists": [{"id": "G" * 22, "name": "Ghost"}], "duration_ms": 180000}


class SetlistIdentityTests(unittest.TestCase):
    def setUp(self):
        for item in (
            patch.object(p, "CACHE_ONLY_SETLIST", False),
            *(patch.dict(getattr(p, cache), clear=True) for cache in CACHES),
        ):
            item.start()
            self.addCleanup(item.stop)

    def discover(self, songs, **identities):
        """The report row of Ghost and the setlist.fm paths it needed. `songs` holds the songs per ID."""
        asked = []

        def setlist_fm(url, params=None):
            asked.append(url.removeprefix("https://api.setlist.fm/rest/1.0/"))
            if url.endswith("/search/artists"):
                return {"artist": [{"name": params["artistName"], "mbid": NAMESAKE}]}
            today = datetime.now(timezone.utc).strftime("%d-%m-%Y")
            played = [{"name": song} for song in songs.get(url.split("/")[-2], [])]
            return {"setlist": [{"eventDate": today, "sets": {"set": [{"song": played}]}}] if played else []}

        def spotify(url, params=None):
            if url.endswith("/top-tracks"):
                return {"tracks": [track("Top Song")]}
            title = params["q"].removeprefix("track:").removesuffix(" artist:Ghost")
            return {"tracks": {"items": [track(title)]}, "artists": {"items": track(title)["artists"]}}

        with (
            patch.object(p, "sl_get", side_effect=setlist_fm),
            patch.object(p, "spotify_get", side_effect=spotify),
            patch("builtins.print"),
            patch.dict(os.environ, {"FESTIVAL_ARTISTS": "", "FESTIVAL_FAST_SORT": ""}),
        ):
            [row] = p.build_playlist(parse(**identities), "", persist_report=False)["report"]
        return row, asked

    def test_verified_id_selects_the_set_lists_without_a_name_search(self):
        songs = {VERIFIED: ["Own Song"], NAMESAKE: ["Foreign Song"]}
        row, asked = self.discover(songs, setlistMbids={"Ghost": VERIFIED})
        self.assertEqual(asked, [f"artist/{VERIFIED}/setlists"])
        self.assertEqual((row["mbid"], row["source"]), (VERIFIED, "setlist.fm"))
        self.assertEqual(row["tracks"], ["Ghost - Own Song", "Ghost - Top Song"])

    def test_verified_id_without_set_lists_falls_back_to_top_tracks(self):
        row, asked = self.discover({NAMESAKE: ["Foreign Song"]}, setlistMbids={"Ghost": VERIFIED})
        self.assertEqual(asked, [f"artist/{VERIFIED}/setlists"])
        self.assertEqual((row["source"], row["tracks"]), ("spotify-fallback", ["Ghost - Top Song"]))

    def test_act_without_a_verified_id_is_still_searched_by_name(self):
        row, asked = self.discover({NAMESAKE: ["Song"]})
        self.assertEqual(asked, ["search/artists", f"artist/{NAMESAKE}/setlists"])
        self.assertEqual(row["mbid"], NAMESAKE)

    def test_reviewed_repertoire_keeps_the_search_for_its_own_set_list_act(self):
        profile = {"key": "reviewed:v1", "setlistArtist": "Reviewed Act"}
        with (
            patch.object(p, "validate_profile"),
            patch.object(p, "select_repertoire_tracks", return_value=([track("Song")], [])) as select,
        ):
            row, asked = self.discover(
                {VERIFIED: ["Own Song"], NAMESAKE: ["Reviewed Song"]},
                setlistMbids={"Ghost": VERIFIED}, spotifyRepertoireProfiles={"Ghost": profile},
            )
        self.assertEqual(asked, ["search/artists", f"artist/{NAMESAKE}/setlists"])
        self.assertEqual(row["mbid"], NAMESAKE)
        self.assertEqual(select.call_args.args[1], {"Reviewed Song": 1})

    def test_only_uuids_of_lineup_acts_are_accepted(self):
        # The export also names acts that never get a playlist place, such as tributes.
        mbids = {"Ghost": VERIFIED, "Ghost Tribute": NAMESAKE}
        self.assertEqual(parse(["Ghost", "Ghost Tribute"], setlistMbids=mbids).mbids, mbids)
        for refused in ({"Other": VERIFIED}, {"Ghost": VERIFIED + "/x"}, {"Ghost": None}, [VERIFIED]):
            with self.subTest(refused=refused), self.assertRaisesRegex(ValueError, "MusicBrainz ID"):
                parse(setlistMbids=refused)

    def test_names_without_distinctive_latin_words_must_be_the_same(self):
        for name, other in (("The The", "The Band"), ("Кино", "Ария")):
            with self.subTest(name=name):
                found = [{"name": other, "mbid": NAMESAKE}]
                with patch.object(p, "sl_get", return_value={"artist": found}):
                    self.assertIsNone(p.search_artist_mbid(name))
                p.MBID_CACHE.clear()
                found.append({"name": name.upper(), "mbid": VERIFIED})
                with patch.object(p, "sl_get", return_value={"artist": found}):
                    self.assertEqual(p.search_artist_mbid(name), VERIFIED)


if __name__ == "__main__":
    unittest.main()

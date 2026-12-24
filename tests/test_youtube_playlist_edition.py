import os
import sys
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ["FESTIVAL_WORKER_STDIO"] = "1"
os.environ["FESTIVAL_REPORT_ONLY"] = "1"
import festival_playlists as planner
import youtube_playlist_plan as youtube
from test_youtube_playlist_plan import PLAYLIST, VIDEOS, Provider


def provider_for(name, creating=False):
    """Plan built by the real title and discovery code, applied to a synthetic provider."""
    entry = {"slug": "synthetic", "name": name, "editionYear": 2027, "artists": ["First"]}
    _, [festival], _ = planner.parse_canonical_festivals({"season": 2027, "festivals": [entry]})
    provider = Provider(creating=creating)
    provider.plan = youtube.discover_plan(
        {
            "slug": festival.key,
            "editionYear": festival.edition_year,
            "expectedUrl": provider.plan["expectedUrl"],
            "sourceReport": {
                "festival": festival.display_name,
                "playlist_name": festival.playlist_name,
                "report": [{"artist": "First", "tracks": ["First - One"]}],
            },
        },
        search=lambda query: {"videoId": VIDEOS[0]},
    )
    if not creating:
        provider.metadata["snippet"].update(
            title=provider.plan["title"], description=provider.plan["description"]
        )
    return provider


class YoutubePlaylistEditionTests(unittest.TestCase):
    def setUp(self):
        clock = patch.object(youtube, "datetime")
        clock.start().now.return_value = datetime(2027, 1, 1)
        self.addCleanup(clock.stop)

    def test_year_like_number_in_festival_name_is_not_an_edition(self):
        for name in ("2000trees", "Festival 2000", "1999 (Live)", "20", "Synthetic festival"):
            for creating in (True, False):
                with self.subTest(name=name, creating=creating):
                    provider = provider_for(name, creating)
                    self.assertEqual(provider.run()["tracks"], 1)
                    self.assertEqual(
                        provider.metadata["snippet"]["title"],
                        f"{name} 2027: Festival Crash Course",
                    )

    def test_other_years_beside_the_festival_name_are_still_refused(self):
        for title, description in [
            ("2000trees 2026: Festival Crash Course", ""),
            ("2000trees: Festival Crash Course", "2000trees 2027"),
            ("2000trees 2027: Festival Crash Course", "2000trees 2026"),
            ("2000trees 2027: Festival Crash Course", "since 2000"),
            ("2000trees 2026 / 2027", ""),
        ]:
            with self.subTest(title=title, description=description):
                provider = provider_for("2000trees")
                provider.metadata["snippet"].update(title=title, description=description)
                with self.assertRaisesRegex(
                    youtube.ReconciliationRequired, "youtube_playlist_edition_mismatch"
                ):
                    provider.run()
                self.assertEqual(provider.writes(), [])

    def test_year_like_digits_in_the_creation_marker_are_not_an_edition(self):
        provider = provider_for("Synthetic festival", creating=True)
        provider.saved["marker"] = "festival-radar:youtube:cmjk2031abcdefgh0001ijkl"
        self.assertEqual(provider.run()["tracks"], 1)
        self.assertEqual(provider.saved["playlistId"], PLAYLIST)
        self.assertTrue(
            provider.metadata["snippet"]["description"].endswith(f"\n[{provider.saved['marker']}]")
        )

    def test_playlist_refused_for_its_marker_is_found_again_without_a_second_one(self):
        provider = provider_for("Synthetic festival", creating=True)
        provider.saved["marker"] = "festival-radar:youtube:cmjk2031abcdefgh0001ijkl"
        created = {
            "title": provider.plan["title"],
            "description": f"{provider.plan['description']}\n[{provider.saved['marker']}]",
        }
        provider.saved.update(sent=True, creationMetadata=created)
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {**created, "channelId": "owner"},
            "status": {"privacyStatus": "public"},
        }
        self.assertEqual(provider.run()["tracks"], 1)
        self.assertEqual(provider.saved["playlistId"], PLAYLIST)
        self.assertNotIn(("POST", "playlists"), provider.calls)

    def test_other_years_beside_the_creation_marker_are_still_refused(self):
        marker = "[festival-radar:youtube:cmjk2031abcdefgh0001ijkl]"
        for description in (f"since 2031\n{marker}", f"{marker}\nsince", f"about {marker}"):
            with self.subTest(description=description):
                provider = provider_for("Synthetic festival")
                provider.metadata["snippet"]["description"] = description
                with self.assertRaisesRegex(
                    youtube.ReconciliationRequired, "youtube_playlist_edition_mismatch"
                ):
                    provider.run()
                self.assertEqual(provider.writes(), [])

    def test_plan_for_another_edition_is_refused_before_any_request(self):
        provider = provider_for("2000trees")
        provider.plan["title"] = "2000trees 2026: Festival Crash Course"
        with self.assertRaisesRegex(
            youtube.ReconciliationRequired, "youtube_playlist_edition_mismatch"
        ):
            provider.run()
        self.assertEqual(provider.calls, [])


if __name__ == "__main__":
    unittest.main()

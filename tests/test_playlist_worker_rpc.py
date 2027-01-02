from datetime import date
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"
sys.path.insert(0, str(SCRIPTS))
import playlist_worker_rpc as rpc
import apply_playlist_plan as spotify
import spotify_auth
import youtube_playlist_plan as youtube


class FilelessWorkerTests(unittest.TestCase):
    def test_actual_spotify_discovery_pipeline_is_fileless_and_stdout_is_only_json(self):
        # Fresh interpreter exercises import-time behaviour too. The cwd is empty;
        # network matching is deterministic, but the real planner and CLI execute.
        harness = (
            "\nimport os,runpy,sys\nos.environ['FESTIVAL_WORKER_STDIO']='1'"
            "\nos.environ['FESTIVAL_REPORT_ONLY']='1'\nimport festival_play"
            "lists as planner\ntrack={'uri':'spotify:track:'+'b'*22,'name'"
            ":'Song','artists':[{'name':'Example Artist'}],'duration_ms':"
            "180000}\nplanner.get_followers=lambda *args:100\nplanner.searc"
            "h_artist_mbid=lambda *args:None\nplanner.spotify_top_tracks=l"
            "ambda *args,**kwargs:(None,[track])\nfrom pathlib import Path"
            "\nfrom unittest.mock import patch\nwith patch.object(Path,'wri"
            "te_text',side_effect=AssertionError('file write')),patch.obj"
            "ect(Path,'read_text',side_effect=AssertionError('file read')"
            "),patch.object(Path,'mkdir',side_effect=AssertionError('mkdi"
            "r')):\n    sys.argv=['playlist_worker_rpc.py','discover-spoti"
            "fy']\n    runpy.run_path(os.environ['RPC_SCRIPT'],run_name='_"
            "_main__')\n"
        )
        value = {
            "season": 2027,
            "festivals": [
                {
                    "slug": "synthetic",
                    "name": "Synthetic",
                    "editionYear": 2027,
                    "headliners": ["Example Artist"],
                    "artists": ["Example Artist"],
                    "playlistUrl": "",
                }
            ],
        }
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                [sys.executable, "-B", "-c", harness],
                input=json.dumps(value),
                text=True,
                capture_output=True,
                cwd=directory,
                env={
                    **os.environ,
                    "PYTHONPATH": str(SCRIPTS),
                    "RPC_SCRIPT": str(SCRIPTS / "playlist_worker_rpc.py"),
                    "SETLIST_API_KEY": "test-only",
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(list(Path(directory).iterdir()), [])
        reply = json.loads(result.stdout)
        self.assertEqual(reply["track_uris"], ["spotify:track:" + "b" * 22])
        self.assertEqual(reply["artists_count"], 1)
        self.assertIn("Example Artist", result.stderr)
        self.assertEqual(reply["playlist_url"], "")

    def test_planner_names_the_acts_that_a_song_report_may_lack(self):
        policy = {"schemaVersion": 1, "excluded": True, "reviewedOriginal": False}
        policy.update(blockedPrimaryNames=[], blockedVersionHints=[])
        for artists, skipped in [
            (["DJ Example", "Heart Attack", "Iron Tribute", "Excluded Artist"], True),
            (["DJ Example", "Example Artist"], False),
        ]:
            festival = {"slug": "synthetic", "name": "Synthetic", "editionYear": 2027, "artists": artists}
            if "Excluded Artist" in artists:
                festival["spotifyTrackPolicies"] = {"Excluded Artist": policy}
            value = {"season": 2027, "festivals": [festival]}
            self.assertIs(rpc.execute("skips-acts", value), skipped)

    def test_spotify_apply_returns_verified_plan_and_keeps_existing_guards(self):
        value = {
            "playlist_id": "a" * 22,
            "playlist_url": "https://open.spotify.com/playlist/" + "a" * 22,
            "track_uris": ["spotify:track:" + "b" * 22],
            "track_count": 1,
        }
        response = type(
            "Response",
            (),
            {
                "content": True,
                "status_code": 200,
                "raise_for_status": lambda self: None,
                "json": lambda self: {
                    "items": [{"item": {"uri": value["track_uris"][0]}}],
                    "next": None,
                },
            },
        )()
        with (
            patch.dict(
                os.environ, {"PLAYLIST_GUARD_NODE": "node", "PLAYLIST_GUARD_SCRIPT": "guard.ts"}
            ),
            patch.object(spotify, "auth_headers", return_value={}),
            patch.object(spotify.subprocess, "run") as guard,
            patch.object(spotify.requests, "request", return_value=response) as request,
            patch("builtins.open", side_effect=AssertionError("file access")),
        ):
            self.assertEqual(rpc.execute("apply-spotify", value), value)
        self.assertEqual(request.call_count, 1)  # Already matches: no provider write.
        self.assertGreaterEqual(guard.call_count, 3)

    def test_youtube_plan_and_exit_categories_are_preserved(self):
        report = {
            "playlist_name": "Synthetic",
            "festival": "Synthetic",
            "report": [{"artist": "Example Artist", "tracks": ["Example Artist - Song"]}],
        }
        discover = youtube.discover_plan
        with (
            patch.object(
                youtube,
                "discover_plan",
                side_effect=lambda value: discover(
                    value, search=lambda query: {"videoId": "00000000001"}
                ),
            ),
            patch("builtins.open", side_effect=AssertionError("file access")),
        ):
            result = rpc.execute(
                "discover-youtube",
                {
                    "sourceReport": report,
                    "slug": "synthetic",
                    "editionYear": 2027,
                    "expectedUrl": "",
                },
            )
        self.assertEqual(result["videoIds"], ["00000000001"])
        for error in [youtube.QuotaBoundReached(), youtube.ReconciliationRequired()]:
            with patch.object(youtube, "run_plan", side_effect=error):
                with self.assertRaises(type(error)):
                    rpc.execute("apply-youtube", {})

    def test_cli_preserves_youtube_quota_and_reconciliation_exit_codes(self):
        harness = """
import os,runpy,sys
import youtube_playlist_plan as youtube
error=getattr(youtube,os.environ['RPC_ERROR'])
def fail(*args):raise error(os.environ['RPC_DETAIL'])
youtube.run_plan=fail
sys.argv=['playlist_worker_rpc.py','apply-youtube']
runpy.run_path(os.environ['RPC_SCRIPT'],run_name='__main__')
"""
        for category, detail, code, marker in [
            ("QuotaBoundReached", "", 2, "youtube_quota_bound_reached"),
            ("ReconciliationRequired", "", 3, "youtube_reconciliation_required"),
            ("NoVerifiedSongs", "youtube_discovery_empty", 1, "youtube_discovery_empty"),
        ]:
            result = subprocess.run(
                [sys.executable, "-B", "-c", harness],
                input="{}",
                text=True,
                capture_output=True,
                env={
                    **os.environ,
                    "PYTHONPATH": str(SCRIPTS),
                    "RPC_SCRIPT": str(SCRIPTS / "playlist_worker_rpc.py"),
                    "RPC_ERROR": category,
                    "RPC_DETAIL": detail,
                },
            )
            self.assertEqual(result.returncode, code)
            self.assertEqual(result.stdout, "")
            self.assertEqual(result.stderr, marker + "\n")

    def test_cli_names_the_cause_and_keeps_details_private(self):
        # The real CLI, plan, token refresh and planner run; only the network and the lease guard are replaced.
        harness = """
import json, os, runpy, subprocess, sys, types
import requests
import ytmusicapi

def answer(*args, **kwargs):
    reply = requests.Response()
    reply.url = "https://PRIVATE_URL.test/"
    reply.status_code = int(os.environ["REPLY_STATUS"])
    reply._content = json.dumps({"error": os.environ["REPLY_ERROR"], "detail": "PRIVATE_REPLY"}).encode()
    return reply

def failed_search(*args, **kwargs):
    raise OSError("PRIVATE_SEARCH")

requests.request = requests.Session.post = answer
ytmusicapi.YTMusic.search = failed_search
subprocess.run = lambda *args, **kwargs: types.SimpleNamespace(stdout="{}")
sys.argv = ["playlist_worker_rpc.py", os.environ["RPC_OPERATION"]]
runpy.run_path(os.environ["RPC_SCRIPT"], run_name="__main__")
"""
        year = date.today().year
        song = {"artist": "Example Artist", "tracks": ["Example Artist - Song"]}
        tributes = ["Example Tribute", "Excluded Artist"]
        festival = {"slug": "synthetic", "name": "Synthetic", "editionYear": year, "artists": tributes}
        policy = {"schemaVersion": 1, "excluded": True, "reviewedOriginal": False}
        policy.update(blockedPrimaryNames=[], blockedVersionHints=[])
        festival["spotifyTrackPolicies"] = {"Excluded Artist": policy}
        plans = {
            "apply-youtube": {
                "slug": "synthetic",
                "editionYear": year,
                "expectedUrl": "",
                "title": f"Synthetic {year}",
                "description": "Synthetic",
                "videoIds": ["00000000001"],
                "artists": 1,
            },
            "discover-youtube": {
                "slug": "synthetic",
                "editionYear": year,
                "expectedUrl": "",
                "sourceReport": {"playlist_name": f"Synthetic {year}", "report": [song]},
            },
            "discover-spotify": {"season": year, "festivals": [festival]},
        }
        client = json.dumps({"client_id": "PRIVATE_ID", "client_secret": "PRIVATE_SECRET"})
        login = {"access_token": "PRIVATE_TOKEN", "refresh_token": "PRIVATE_TOKEN"}
        expired, valid = (json.dumps({**login, "expires_at": time}) for time in (0, 2**40))
        for operation, files, status, error, reason in [
            ("apply-youtube", None, 200, "", "youtube_credentials_missing"),
            ("apply-youtube", (client, None), 200, "", "youtube_credentials_missing"),
            ("apply-youtube", (client, ""), 200, "", "youtube_credentials_missing"),
            ("apply-youtube", (client, "{}"), 200, "", "youtube_credentials_missing"),
            ("apply-youtube", (None, expired), 200, "", "youtube_credentials_missing"),
            # Google answers 400 when it refuses the refresh token and 401 when it refuses the client.
            ("apply-youtube", (client, expired), 400, "invalid_grant", "youtube_unauthorized"),
            ("apply-youtube", (client, expired), 401, "invalid_client", "youtube_unauthorized"),
            ("apply-youtube", (client, expired), 401, "deleted_client", "youtube_unauthorized"),
            ("apply-youtube", (client, expired), 503, "unavailable", "playlist_rpc_failed"),
            # A valid access token needs no refresh, so the client file is not read for it.
            ("apply-youtube", (None, valid), 401, "", "youtube_unauthorized"),
            ("apply-youtube", (None, valid), 503, "", "playlist_rpc_failed"),
            ("discover-youtube", None, 200, "", "youtube_search_unavailable"),
            ("discover-spotify", None, 200, "", "playlist_no_eligible_artist"),
        ]:
            with (
                self.subTest(operation=operation, files=files, status=status, error=error),
                tempfile.TemporaryDirectory() as directory,
            ):
                env = {
                    **os.environ,
                    "PYTHONPATH": str(SCRIPTS),
                    "RPC_SCRIPT": str(SCRIPTS / "playlist_worker_rpc.py"),
                    "RPC_OPERATION": operation,
                    "REPLY_STATUS": str(status),
                    "REPLY_ERROR": error,
                    "PLAYLIST_GUARD_NODE": "node",
                    "YOUTUBE_GUARD_SCRIPT": "guard.ts",
                    "SETLIST_API_KEY": "test-only",
                }
                names = ("YOUTUBE_MUSIC_CREDENTIALS_FILE", "YOUTUBE_MUSIC_OAUTH_FILE")
                for name, content in zip(names, files or (None, None)):
                    env.pop(name, None)
                    path = Path(directory) / name
                    if files:
                        env[name] = str(path)
                    if content is not None:
                        path.write_text(content, encoding="utf-8")
                result = subprocess.run(
                    [sys.executable, "-B", "-c", harness],
                    input=json.dumps(plans[operation]),
                    text=True,
                    capture_output=True,
                    env=env,
                )
                self.assertEqual(
                    (result.returncode, result.stdout, result.stderr), (1, "", reason + "\n")
                )

    def test_worker_spotify_token_cache_is_memory_only(self):
        with (
            patch.dict(
                os.environ, {"FESTIVAL_WORKER_STDIO": "1", "SPOTIFY_REFRESH_TOKEN": "test-only"}
            ),
            patch.object(spotify_auth, "_WORKER_TOKENS", None),
            patch.object(Path, "exists", side_effect=AssertionError("file read")),
            patch.object(Path, "mkdir", side_effect=AssertionError("mkdir")),
            patch.object(Path, "write_text", side_effect=AssertionError("file write")),
        ):
            self.assertEqual(spotify_auth.load_tokens()["refresh_token"], "test-only")
            spotify_auth.save_tokens({"access_token": "test-only-access"})
            self.assertEqual(spotify_auth.load_tokens(), {"access_token": "test-only-access"})

    def test_cli_errors_do_not_expose_input_and_do_not_write_files(self):
        for operation, value in [
            ("unknown", {}),
            ("apply-spotify", {"private": "PRIVATE_VALUE"}),
            ("discover-spotify", {"private": "PRIVATE_VALUE"}),
        ]:
            with tempfile.TemporaryDirectory() as directory:
                result = subprocess.run(
                    [sys.executable, "-B", str(SCRIPTS / "playlist_worker_rpc.py"), operation],
                    input=json.dumps(value),
                    text=True,
                    capture_output=True,
                    cwd=directory,
                )
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertEqual(result.stderr, "playlist_rpc_failed\n")
                self.assertEqual(list(Path(directory).iterdir()), [])


if __name__ == "__main__":
    unittest.main()

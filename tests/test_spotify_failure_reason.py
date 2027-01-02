import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"

# The real CLI, planner and token refresh run; only the network, waits and the lease guard are replaced.
HARNESS = """
import os, runpy, sys, time
import lease_guard
import requests

def answer(method, url, **kwargs):
    rejected = url.startswith(f"https://{os.environ['REJECTING_HOST']}/")
    if rejected and os.environ["REJECTED_STATUS"] == "timeout":
        raise requests.ReadTimeout("PRIVATE_URL", request=requests.Request(method, url).prepare())
    reply = requests.Response()
    reply.url = url
    status = os.environ["REJECTED_STATUS"]
    reply.status_code = int(status) if rejected and status.isdigit() else 200
    reply._content = b'{"error": "PRIVATE_REPLY", "access_token": "PRIVATE_TOKEN"}'
    return reply

requests.request = answer
requests.post = lambda url, **kwargs: answer("POST", url, **kwargs)
def ask(*question):
    if os.environ["REJECTED_STATUS"] == "lease":
        raise lease_guard.LeaseRefused("PRIVATE")
    return {}

lease_guard.ask = ask
time.sleep = lambda seconds: None
sys.argv = ["playlist_worker_rpc.py", os.environ["RPC_OPERATION"]]
runpy.run_path(os.environ["RPC_SCRIPT"], run_name="__main__")
"""

PLAN = {
    "playlist_id": "a" * 22,
    "playlist_url": "https://open.spotify.com/playlist/" + "a" * 22,
    "track_uris": ["spotify:track:" + "b" * 22],
    "track_count": 1,
}
CATALOG = {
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
API = "api.spotify.com"
LOGIN = "accounts.spotify.com"


class SpotifyFailureReasonTests(unittest.TestCase):
    def test_cli_names_the_rejection_and_keeps_the_reply_private(self):
        for operation, host, status, reason in [
            ("apply-spotify", API, 401, "spotify_unauthorized"),
            ("apply-spotify", API, 429, "spotify_rate_limited"),
            ("apply-spotify", API, 404, "spotify_not_found"),
            ("discover-spotify", API, 401, "spotify_unauthorized"),
            # A revoked refresh token; the same status from the API is a faulty request.
            ("apply-spotify", LOGIN, 400, "spotify_unauthorized"),
            ("apply-spotify", API, 400, "spotify_rejected_400"),
            ("apply-spotify", API, 502, "spotify_rejected_502"),
            ("apply-spotify", API, "timeout", "spotify_unreachable"),
            # The login did not answer: that says nothing about the playlist request.
            ("apply-spotify", LOGIN, "timeout", "playlist_rpc_failed"),
            ("apply-spotify", API, "lease", "playlist_lease_refused"),
            # An accepted reply without the expected fields raises a KeyError.
            ("apply-spotify", API, 200, "playlist_rpc_failed"),
        ]:
            with self.subTest(operation=operation, host=host, status=status):
                result = subprocess.run(
                    [sys.executable, "-B", "-c", HARNESS],
                    input=json.dumps(PLAN if operation == "apply-spotify" else CATALOG),
                    text=True,
                    capture_output=True,
                    env={
                        **os.environ,
                        "PYTHONPATH": str(SCRIPTS),
                        "RPC_SCRIPT": str(SCRIPTS / "playlist_worker_rpc.py"),
                        "RPC_OPERATION": operation,
                        "REJECTING_HOST": host,
                        "REJECTED_STATUS": str(status),
                        "SETLIST_API_KEY": "test-only",
                        "SPOTIFY_CLIENT_ID": "test-only",
                        "SPOTIFY_CLIENT_SECRET": "test-only",
                        "SPOTIFY_REFRESH_TOKEN": "test-only",
                    },
                )
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertEqual(result.stderr, reason + "\n")


if __name__ == "__main__":
    unittest.main()

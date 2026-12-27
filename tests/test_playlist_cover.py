import base64
import json
import os
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import requests

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
import playlist_cover
import playlist_worker_rpc as rpc
import youtube_music_transfer

IMAGE = b"\xff\xd8\r\nsynthetic jpeg\xff\xd9"
SPOTIFY_ID = "a" * 22
SPOTIFY_IMAGES = f"https://api.spotify.com/v1/playlists/{SPOTIFY_ID}/images"
YOUTUBE_ID = "PLsynthetic001"
URLS = {
    "spotify": f"https://open.spotify.com/playlist/{SPOTIFY_ID}",
    "youtube": f"https://music.youtube.com/playlist?list={YOUTUBE_ID}",
}
PRIVATE = "PRIVATE_REPLY"


def reply(body=None, status=200, headers=None):
    response = requests.Response()
    response.status_code = status
    response._content = b"" if body is None else json.dumps(body).encode()
    response.headers.update(headers or {})
    return response


def google_error(status, reason):
    error = {"code": status, "message": PRIVATE, "errors": [{"reason": reason}]}
    return reply({"error": error}, status)


class PlaylistCoverTests(unittest.TestCase):
    def setUp(self):
        self.images = {"spotify": ["https://image.test/mosaic"], "youtube": []}
        self.writes = []
        self.refusal = None
        self.unreadable = None
        self.shown = True
        self.waits = []
        self.snippet = {"title": "Synthetic 2027: Lineup", "description": "Songs for 2027"}

    def provider(self, method, url, headers, params=None, data=None, **kwargs):
        self.assertEqual(headers["Authorization"], "Bearer synthetic")
        spotify = url == SPOTIFY_IMAGES
        if method == "GET":
            if self.writes and self.unreadable is not None:
                if isinstance(self.unreadable, Exception):
                    raise self.unreadable
                return self.unreadable
            if spotify:
                return reply([{"url": image} for image in self.images["spotify"]])
            if url == playlist_cover.YOUTUBE_PLAYLISTS:
                self.assertEqual(params, {"part": "snippet", "id": YOUTUBE_ID})
                return reply({"items": [{"id": YOUTUBE_ID, "snippet": self.snippet}]})
            self.assertEqual(url, playlist_cover.YOUTUBE_API)
            self.assertEqual(params, {"part": "snippet", "parent": YOUTUBE_ID})
            return reply({"items": self.images["youtube"]})
        self.writes.append((method, url, headers["Content-Type"], params, data))
        if isinstance(self.refusal, Exception):
            raise self.refusal
        if self.refusal is not None:
            return self.refusal
        if spotify:
            if self.shown:
                self.images["spotify"] = [f"https://image.test/{len(self.writes)}"]
            return reply(status=202)
        self.assertEqual(url, playlist_cover.YOUTUBE_UPLOAD)
        image = {"id": "synthetic-image", "snippet": {"playlistId": YOUTUBE_ID, "type": "hero"}}
        if self.shown:
            self.images["youtube"] = [image]
        return reply(image)

    def upload(self, provider, scope="playlist-modify-public ugc-image-upload"):
        login = {"Authorization": "Bearer synthetic"}
        value = {"url": URLS[provider]}
        image = base64.b64encode(IMAGE).decode()
        with (
            patch.object(requests, "request", side_effect=self.provider),
            patch.object(playlist_cover, "auth_headers", return_value=login),
            patch.object(playlist_cover, "load_tokens", return_value={"scope": scope}),
            patch.object(youtube_music_transfer, "youtube_data_api_headers", return_value=login),
            patch.dict(os.environ, YOUTUBE_MUSIC_CREDENTIALS_FILE="client"),
            patch.dict(os.environ, YOUTUBE_MUSIC_OAUTH_FILE="token"),
            patch("time.sleep", side_effect=self.waits.append),
        ):
            edition = {"festival": "Synthetic", "year": 2027}
            before = rpc.execute("cover-" + provider, {**value, "edition": edition})
            if "images" not in before:
                return before
            value.update(image=image, before=before["images"])
            return rpc.execute("cover-" + provider, value)

    def test_spotify_receives_one_base64_jpeg_and_shows_a_new_image(self):
        self.assertEqual(self.upload("spotify"), {})
        self.assertEqual(
            self.writes, [("PUT", SPOTIFY_IMAGES, "image/jpeg", None, base64.b64encode(IMAGE))]
        )

    def test_spotify_login_without_the_image_scope_sends_nothing(self):
        with patch.object(self, "provider", side_effect=AssertionError("No request expected")):
            result = self.upload("spotify", scope="playlist-modify-public playlist-modify-private")
        self.assertEqual(result, {"reason": "spotify_scope_missing", "unclear": False})

    def test_youtube_inserts_the_first_cover_and_replaces_the_next_one(self):
        self.assertEqual(self.upload("youtube"), {})
        self.assertEqual(self.upload("youtube"), {})
        sent = []
        for method, _, content_type, params, data in self.writes:
            boundary = re.fullmatch(r"multipart/related; boundary=(\S+)", content_type).group(1)
            _, metadata, media, end = data.split(f"--{boundary}".encode())
            self.assertEqual(media, b"\r\nContent-Type: image/jpeg\r\n\r\n" + IMAGE + b"\r\n")
            self.assertEqual(end, b"--\r\n")
            sent.append((method, params, json.loads(metadata.split(b"\r\n\r\n")[1])))
        snippet = {"playlistId": YOUTUBE_ID, "type": "hero"}
        self.assertEqual(
            sent,
            [
                ("POST", {"uploadType": "multipart", "part": "snippet"}, {"snippet": snippet}),
                ("PUT", {"uploadType": "multipart"}, {"id": "synthetic-image"}),
            ],
        )

    def test_youtube_playlist_of_another_edition_keeps_its_image(self):
        for title, description in [
            ("Synthetic 2026: Lineup", "Songs for 2027"),
            ("Synthetic 2027: Lineup", "Songs for 2026"),
            ("My favourite songs", ""),
        ]:
            with self.subTest(title=title, description=description):
                self.snippet = {"title": title, "description": description}
                refused = {"reason": "youtube_playlist_edition_mismatch", "unclear": False}
                self.assertEqual(self.upload("youtube"), refused)
                self.assertEqual(self.writes, [])

    def test_refusals_name_a_reason_without_the_private_reply(self):
        for provider, refusal, reason in [
            ("spotify", reply({"error": PRIVATE}, 403), "spotify_rejected_403"),
            ("spotify", reply({"error": PRIVATE}, 429), "spotify_rejected_429"),
            ("youtube", google_error(403, "forbidden"), "youtube_rejected_403_forbidden"),
            (
                "youtube",
                google_error(400, "playlistTypeUnsupported"),
                "youtube_rejected_400_playlistTypeUnsupported",
            ),
            ("youtube", google_error(403, PRIVATE + " text"), "youtube_rejected_403"),
            ("youtube", reply(PRIVATE, 500), "youtube_rejected_500"),
        ]:
            with self.subTest(reason=reason):
                self.writes.clear()
                self.refusal = refusal
                unclear = refusal.status_code == 500
                self.assertEqual(self.upload(provider), {"reason": reason, "unclear": unclear})
                self.assertEqual(len(self.writes), 1)

    def test_lost_answer_to_an_upload_is_unclear(self):
        self.refusal = requests.Timeout(PRIVATE)
        for provider in URLS:
            with self.subTest(provider=provider):
                self.assertEqual(self.upload(provider), {"reason": "cover_failed", "unclear": True})

    def test_failed_read_after_an_accepted_upload_is_unclear(self):
        paused = {"reason": "spotify_paused", "retryAfterSeconds": 7200, "unclear": True}
        for provider, failure, expected in [
            ("spotify", requests.Timeout(PRIVATE), {"reason": "cover_failed", "unclear": True}),
            ("spotify", reply({}, 503), {"reason": "spotify_rejected_503", "unclear": True}),
            ("spotify", reply({}, 401), {"reason": "spotify_rejected_401", "unclear": True}),
            ("spotify", reply({}, 429, {"Retry-After": "7200"}), paused),
            (
                "youtube",
                google_error(403, "quotaExceeded"),
                {"reason": "youtube_rejected_403_quotaExceeded", "unclear": True},
            ),
        ]:
            with self.subTest(expected=expected):
                self.writes.clear()
                self.unreadable = failure
                self.assertEqual(self.upload(provider), expected)
                self.assertEqual(len(self.writes), 1)

    def test_long_spotify_wait_is_reported(self):
        self.refusal = reply({}, 429, {"Retry-After": "7200"})
        result = self.upload("spotify")
        self.assertEqual(result, {"reason": "spotify_paused", "retryAfterSeconds": 7200})

    def test_accepted_image_that_is_never_shown_is_not_sent_again(self):
        self.shown = False
        for provider in URLS:
            with self.subTest(provider=provider):
                self.writes.clear()
                self.waits.clear()
                self.assertEqual(self.upload(provider), {"reason": "cover_not_confirmed"})
                self.assertEqual(len(self.writes), 1)
                self.assertEqual(sum(self.waits), 31)


if __name__ == "__main__":
    unittest.main()

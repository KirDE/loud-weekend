"""Upload one rendered cover and confirm it. A refusal keeps the artwork and names its reason."""

import base64
import json
import os
import re
import time
from pathlib import Path

import requests
from spotify_auth import SpotifyPaused, auth_headers, load_tokens, spotify_wait_seconds

YOUTUBE_API = "https://www.googleapis.com/youtube/v3/playlistImages"
YOUTUBE_UPLOAD = "https://www.googleapis.com/upload/youtube/v3/playlistImages"
BOUNDARY = "loud-weekend-cover"


class CoverRefused(RuntimeError):
    pass


def call(provider, method, url, headers, **kwargs):
    response = requests.request(method, url, headers=headers, timeout=30, **kwargs)
    if response.status_code < 400:
        return response.json() if response.content else {}
    reason = f"{provider}_rejected_{response.status_code}"
    if provider == "spotify" and response.status_code == 429:
        spotify_wait_seconds(response, 0)
    if provider == "youtube":
        try:
            detail = response.json()["error"]["errors"][0]["reason"]
            if re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", detail):
                reason += f"_{detail}"
        except (KeyError, IndexError, TypeError, ValueError):
            pass
    raise CoverRefused(reason)


def confirm(read, matches):
    # A provider may accept an upload before it lists the image. Only the read is repeated.
    for delay in (1, 2, 4, 8, 16):
        time.sleep(delay)
        if matches(read()):
            return
    raise CoverRefused("cover_not_confirmed")


def upload_spotify(playlist_id, image):
    headers = auth_headers()
    if "ugc-image-upload" not in load_tokens().get("scope", "").split():
        raise CoverRefused("spotify_scope_missing")
    url = f"https://api.spotify.com/v1/playlists/{playlist_id}/images"

    def read():
        return [item["url"] for item in call("spotify", "GET", url, headers)]

    before = read()
    body = base64.b64encode(image)
    call("spotify", "PUT", url, {**headers, "Content-Type": "image/jpeg"}, data=body)
    confirm(read, lambda images: images and images != before)


def upload_youtube(playlist_id, image):
    from youtube_music_transfer import youtube_data_api_headers

    headers = youtube_data_api_headers(
        Path(os.environ["YOUTUBE_MUSIC_CREDENTIALS_FILE"]),
        Path(os.environ["YOUTUBE_MUSIC_OAUTH_FILE"]),
    )

    def read():
        params = {"part": "snippet", "parent": playlist_id}
        page = call("youtube", "GET", YOUTUBE_API, headers, params=params)
        return [item["id"] for item in page.get("items", []) if item["snippet"]["type"] == "hero"]

    # A playlist has one image of this type. A second insert would be refused.
    current = read()
    if current:
        method, metadata, params = "PUT", {"id": current[0]}, {}
    else:
        method, params = "POST", {"part": "snippet"}
        metadata = {"snippet": {"playlistId": playlist_id, "type": "hero"}}
    body = b"\r\n".join(
        [
            f"--{BOUNDARY}\r\nContent-Type: application/json; charset=UTF-8\r\n".encode(),
            json.dumps(metadata).encode(),
            f"--{BOUNDARY}\r\nContent-Type: image/jpeg\r\n".encode(),
            image,
            f"--{BOUNDARY}--\r\n".encode(),
        ]
    )
    call(
        "youtube",
        method,
        YOUTUBE_UPLOAD,
        {**headers, "Content-Type": f"multipart/related; boundary={BOUNDARY}"},
        params={"uploadType": "multipart", **params},
        data=body,
    )
    confirm(read, bool)


def upload_cover(provider, value):
    playlist_id = re.split(r"[/=]", value["url"])[-1]
    image = base64.b64decode(value["image"], validate=True)
    try:
        (upload_spotify if provider == "spotify" else upload_youtube)(playlist_id, image)
    except CoverRefused as refusal:
        return {"reason": str(refusal)}
    except SpotifyPaused as pause:
        return {"reason": "spotify_paused", "retryAfterSeconds": pause.seconds}
    return {}

"""Read the images of a playlist, or upload one rendered cover and confirm it."""

import base64
import json
import os
import re
import time
from pathlib import Path

import requests
from spotify_auth import SpotifyPaused, auth_headers, load_tokens, spotify_wait_seconds

YOUTUBE_API = "https://www.googleapis.com/youtube/v3/playlistImages"
YOUTUBE_PLAYLISTS = "https://www.googleapis.com/youtube/v3/playlists"
YOUTUBE_UPLOAD = "https://www.googleapis.com/upload/youtube/v3/playlistImages"
BOUNDARY = "loud-weekend-cover"


class CoverRefused(RuntimeError):
    """`unclear` means that the provider may have accepted the request nevertheless."""

    def __init__(self, reason, unclear=False):
        super().__init__(reason)
        self.unclear = unclear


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
    raise CoverRefused(reason, response.status_code == 408 or response.status_code >= 500)


def spotify_images(playlist_id, edition):
    headers = auth_headers()
    if "ugc-image-upload" not in load_tokens().get("scope", "").split():
        raise CoverRefused("spotify_scope_missing")
    url = f"https://api.spotify.com/v1/playlists/{playlist_id}/images"

    def read():
        return [item["url"] for item in call("spotify", "GET", url, headers)]

    def write(image, before):
        body = base64.b64encode(image)
        call("spotify", "PUT", url, {**headers, "Content-Type": "image/jpeg"}, data=body)

    return read, write


def youtube_images(playlist_id, edition):
    from youtube_music_transfer import youtube_data_api_headers
    from youtube_playlist_plan import ReconciliationRequired, require_edition

    headers = youtube_data_api_headers(
        Path(os.environ["YOUTUBE_MUSIC_CREDENTIALS_FILE"]),
        Path(os.environ["YOUTUBE_MUSIC_OAUTH_FILE"]),
    )

    def require_same_edition():
        # The title may have changed since the worker synchronized this playlist.
        params = {"part": "snippet", "id": playlist_id}
        page = call("youtube", "GET", YOUTUBE_PLAYLISTS, headers, params=params)
        items = page.get("items", [])
        try:
            if [item["id"] for item in items] != [playlist_id]:
                raise ReconciliationRequired("youtube_playlist_edition_mismatch")
            require_edition(items[0]["snippet"], edition["festival"], edition["year"])
        except ReconciliationRequired as error:
            raise CoverRefused(str(error)) from None

    def read():
        if edition:
            require_same_edition()
        params = {"part": "snippet", "parent": playlist_id}
        page = call("youtube", "GET", YOUTUBE_API, headers, params=params)
        return [item["id"] for item in page.get("items", []) if item["snippet"]["type"] == "hero"]

    def write(image, before):
        # A playlist has one image of this type. A second insert would be refused.
        if before:
            method, metadata, params = "PUT", {"id": before[0]}, {}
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

    return read, write


def confirm(read, shown):
    # A provider may accept an upload before it lists the image. Only the read is repeated.
    for delay in (1, 2, 4, 8, 16):
        time.sleep(delay)
        if shown(read()):
            return {}
    return {"reason": "cover_not_confirmed"}


def attempt(action):
    """The result of the action, or why there is none."""
    try:
        return action()
    except CoverRefused as refusal:
        return {"reason": str(refusal), "unclear": refusal.unclear}
    except SpotifyPaused as pause:
        return {"reason": "spotify_paused", "retryAfterSeconds": pause.seconds}
    except requests.RequestException:
        return {"reason": "cover_failed", "unclear": True}


def cover(provider, value):
    """Without an image only read which images the playlist shows. Otherwise upload the image and confirm it.

    The read before an upload names the edition: a playlist of another edition is refused there.
    """
    playlist_id = re.split(r"[/=]", value["url"])[-1]

    def run():
        images = spotify_images if provider == "spotify" else youtube_images
        read, write = images(playlist_id, value.get("edition"))
        if "image" not in value:
            return {"images": read()}
        before = value["before"]
        write(base64.b64decode(value["image"], validate=True), before)
        # From here on the image is accepted, so a failed read must not look like a refused upload.
        shown = bool if provider == "youtube" else lambda images: images and images != before
        reply = attempt(lambda: confirm(read, shown))
        accepted = not reply or reply["reason"] == "cover_not_confirmed"
        return reply if accepted else {**reply, "unclear": True}

    return attempt(run)

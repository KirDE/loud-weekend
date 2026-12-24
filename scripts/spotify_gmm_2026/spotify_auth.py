from __future__ import annotations

import base64
import json
import os
import re
import time
from pathlib import Path

import requests

TOKEN_PATH = Path(os.environ.get("SPOTIFY_TOKEN_PATH", "tmp/spotify_tokens.json"))
_WORKER_TOKENS = None
REDIRECT_URI = os.environ.get("SPOTIFY_REDIRECT_URI", "http://127.0.0.1:8888/callback")
CLIENT_ID = os.environ.get("SPOTIFY_CLIENT_ID")
CLIENT_SECRET = os.environ.get("SPOTIFY_CLIENT_SECRET")
# Longest single wait inside a run.
MAX_RETRY_AFTER_SECONDS = float(os.environ.get("FESTIVAL_MAX_RETRY_AFTER_SECONDS", "60"))
# The worker stops this process after 600 seconds. The rest is for the last lookups and the reply.
LAST_WAIT_ENDS_SECONDS = 480
RUN_STARTED = time.monotonic()


class SpotifyAuthError(RuntimeError):
    pass


class SpotifyPaused(RuntimeError):
    """Spotify asked for a wait that does not fit into this run."""

    def __init__(self, seconds: int):
        super().__init__(f"Spotify asked for a pause of {seconds} seconds")
        self.seconds = seconds


def spotify_wait_seconds(response, fallback: float) -> float:
    """The wait before the next request. A wait that is too long for this run ends the run."""
    header = response.headers.get("Retry-After") or ""
    if not re.fullmatch(r"[0-9]+", header):
        return fallback
    seconds = int(header)
    elapsed = time.monotonic() - RUN_STARTED
    if seconds > MAX_RETRY_AFTER_SECONDS or elapsed + seconds > LAST_WAIT_ENDS_SECONDS:
        raise SpotifyPaused(seconds)
    return seconds


def _require_env() -> None:
    if not CLIENT_ID or not CLIENT_SECRET:
        raise SpotifyAuthError("SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are required")


def _basic_auth_header() -> str:
    raw = f"{CLIENT_ID}:{CLIENT_SECRET}".encode()
    return "Basic " + base64.b64encode(raw).decode()


def _token_request(data: dict, retries=4) -> dict:
    _require_env()
    for attempt in range(retries + 1):
        try:
            response = requests.post(
                "https://accounts.spotify.com/api/token",
                headers={"Authorization": _basic_auth_header()},
                data=data,
                timeout=30,
            )
        except requests.exceptions.RequestException:
            if attempt < retries:
                time.sleep(max(5, 2**attempt))
                continue
            raise
        if response.status_code in {500, 502, 503, 504, 429}:
            wait = spotify_wait_seconds(response, max(5, 2**attempt))
            if attempt < retries:
                time.sleep(wait)
                continue
        response.raise_for_status()
        payload = response.json()
        payload["obtained_at"] = int(time.time())
        return payload
    response.raise_for_status()
    return {}


def load_tokens() -> dict:
    if os.environ.get("FESTIVAL_WORKER_STDIO") == "1":
        return dict(_WORKER_TOKENS or {"refresh_token": os.environ.get("SPOTIFY_REFRESH_TOKEN")})
    if not TOKEN_PATH.exists():
        refresh_token = os.environ.get("SPOTIFY_REFRESH_TOKEN")
        return {"refresh_token": refresh_token} if refresh_token else {}
    return json.loads(TOKEN_PATH.read_text(encoding="utf-8"))


def save_tokens(tokens: dict) -> None:
    global _WORKER_TOKENS
    if os.environ.get("FESTIVAL_WORKER_STDIO") == "1":
        _WORKER_TOKENS = dict(tokens)
        return
    TOKEN_PATH.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_PATH.write_text(json.dumps(tokens, ensure_ascii=False, indent=2), encoding="utf-8")


def exchange_code(code: str) -> dict:
    tokens = _token_request(
        {
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": REDIRECT_URI,
        }
    )
    save_tokens(tokens)
    return tokens


def refresh_access_token(refresh_token: str | None = None) -> dict:
    tokens = load_tokens()
    refresh_token = refresh_token or tokens.get("refresh_token")
    if not refresh_token:
        raise SpotifyAuthError("No refresh_token available. Run code exchange first.")
    refreshed = _token_request(
        {
            "grant_type": "refresh_token",
            "refresh_token": refresh_token,
        }
    )
    if "refresh_token" not in refreshed:
        refreshed["refresh_token"] = refresh_token
    merged = {**tokens, **refreshed}
    save_tokens(merged)
    return merged


def get_valid_access_token() -> str:
    tokens = load_tokens()
    access_token = tokens.get("access_token")
    expires_in = tokens.get("expires_in", 0)
    obtained_at = tokens.get("obtained_at", 0)
    now = int(time.time())
    if access_token and now < obtained_at + int(expires_in) - 120:
        return access_token
    refreshed = refresh_access_token(tokens.get("refresh_token"))
    return refreshed["access_token"]


def auth_headers() -> dict:
    return {"Authorization": f"Bearer {get_valid_access_token()}"}

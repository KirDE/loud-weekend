"""One bounded JSON request/reply; authoritative plans/checkpoints remain in DB."""

from __future__ import annotations

import contextlib
import json
import os
import sys
from urllib.parse import urlsplit

MAX_INPUT_BYTES = 8 * 1024 * 1024
SPOTIFY_REJECTIONS = {
    ("api.spotify.com", 401): "spotify_unauthorized",
    ("api.spotify.com", 404): "spotify_not_found",
    ("api.spotify.com", 429): "spotify_rate_limited",
    # The login service answers 400 when it refuses the refresh token or the client secret.
    ("accounts.spotify.com", 400): "spotify_unauthorized",
    ("accounts.spotify.com", 401): "spotify_unauthorized",
    ("accounts.spotify.com", 429): "spotify_rate_limited",
    **{
        ("api.spotify.com", status): f"spotify_rejected_{status}"
        for status in (400, 403, 500, 502, 503, 504)
    },
}


class NoEligibleArtist(ValueError):
    pass


def execute(operation, value):
    if operation == "select-user-tracks":
        from selection_tracks import select_selection_tracks

        return select_selection_tracks(value)
    if operation == "discover-spotify":
        # Set before import: the planner reads both values when it is loaded.
        os.environ["FESTIVAL_WORKER_STDIO"] = "1"
        os.environ["FESTIVAL_REPORT_ONLY"] = "1"
        import festival_playlists as planner
        from spotify_auth import SpotifyPaused

        if not planner.WORKER_STDIO or not planner.REPORT_ONLY:
            raise RuntimeError("Fileless report-only planner required")
        planner.require_setlist_api_key()
        _, festivals, skipped = planner.parse_canonical_festivals(value)
        if skipped:  # Every act is excluded by its policy or looks like a tribute act.
            raise NoEligibleArtist
        if len(festivals) != 1:
            raise ValueError("Exactly one eligible edition required")
        progress = {}
        try:
            return planner.build_playlist(
                festivals[0],
                "",
                discovery_checkpoint=value.get("discoveryCheckpoint"),
                discovery_budget=120,
                discovery_progress=progress,
            )
        except SpotifyPaused as pause:
            return {**progress, "retryAfterSeconds": pause.seconds}
    if operation == "skips-acts":
        from festival_playlists import parse_canonical_festivals

        _, festivals, _ = parse_canonical_festivals(value)
        return not festivals  # An act that the planner accepts would be part of the song report.
    if operation == "apply-spotify":
        from apply_playlist_plan import run_plan
        from spotify_auth import SpotifyPaused

        try:
            return run_plan(value)
        except SpotifyPaused as pause:
            return {"retryAfterSeconds": pause.seconds}
    if operation in ("discover-youtube", "apply-youtube"):
        from youtube_playlist_plan import run_plan

        return run_plan(operation.split("-")[0], value)
    if operation in ("cover-spotify", "cover-youtube"):
        from playlist_cover import cover

        return cover(operation.split("-")[1], value)
    raise ValueError("Unknown playlist operation")


def spotify_failure(error):
    """Only the kind of error, the host and the HTTP status decide; the URL and the reply stay private."""
    import requests
    from lease_guard import LeaseRefused

    if isinstance(error, LeaseRefused):
        return "playlist_lease_refused"
    response = getattr(error, "response", None)
    if response is None:
        host = urlsplit(getattr(getattr(error, "request", None), "url", None) or "").hostname
        lost = isinstance(error, (requests.ConnectionError, requests.Timeout))
        return "spotify_unreachable" if lost and host == "api.spotify.com" else None
    return SPOTIFY_REJECTIONS.get((urlsplit(response.url).hostname, response.status_code))


def main():
    os.environ["FESTIVAL_WORKER_STDIO"] = "1"
    sys.dont_write_bytecode = True
    if len(sys.argv) != 2:
        raise ValueError("Exactly one operation required")
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError("Playlist request too large")
    value = json.loads(raw)
    # Existing planner progress is diagnostic; stdout contains only the reply.
    with contextlib.redirect_stdout(sys.stderr):
        result = execute(sys.argv[1], value)
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if len(sys.argv) == 2 and sys.argv[1] == "select-user-tracks":
            sys.stderr.write("selection_track_policy_failed\n")
            sys.exit(1)
        from apply_playlist_plan import SpotifyReadbackMismatch

        if isinstance(error, SpotifyReadbackMismatch):
            sys.stderr.write("spotify_readback_mismatch\n")
            sys.exit(1)
        if isinstance(error, NoEligibleArtist):
            sys.stderr.write("playlist_no_eligible_artist\n")
            sys.exit(1)
        failure = spotify_failure(error)
        if failure:
            sys.stderr.write(failure + "\n")
            sys.exit(1)
        from youtube_playlist_plan import (
            QuotaBoundReached,
            ReconciliationRequired,
            ProviderWriteRejected,
            ProviderQuotaExceeded,
            NamedFailure,
            failure_diagnostic,
        )

        if isinstance(error, QuotaBoundReached):
            sys.stderr.write("youtube_quota_bound_reached\n")
            sys.exit(2)
        if isinstance(error, ReconciliationRequired):
            detail = failure_diagnostic(error)
            sys.stderr.write(
                "youtube_reconciliation_required\n"
                + (detail + "\n" if detail != "youtube_plan_failed" else "")
            )
            sys.exit(3)
        if isinstance(error, (ProviderWriteRejected, ProviderQuotaExceeded, NamedFailure)):
            sys.stderr.write(failure_diagnostic(error) + "\n")
            sys.exit(1)
        sys.stderr.write("playlist_rpc_failed\n")
        sys.exit(1)

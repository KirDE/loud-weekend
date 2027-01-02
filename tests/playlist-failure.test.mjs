import test from "node:test";
import assert from "node:assert/strict";
import {
  youtubeHoldReasons,
  playlistFailure,
  isPlaylistRefreshFailure,
  playlistFailureCause,
} from "../lib/catalog/playlist-failure.ts";

test("a failure keeps the provider stage and an exact allowlisted reason, not raw stderr", () => {
  const error = {
    stderr:
      "private request body\nyoutube_reconciliation_required\nyoutube_insert_readback_failed\n",
    message: "private URL",
  };
  const line = playlistFailure("youtube_apply", error);
  assert.equal(
    line,
    "playlist_worker_failed stage=youtube_apply reason=youtube_insert_readback_failed",
  );
  assert.equal(isPlaylistRefreshFailure(line), true);
  for (const value of [
    `private token\n${line}\nprivate details`,
    line + " extra-secret",
    line.replace("youtube_apply", "arbitrary"),
    line.replace("youtube_insert_readback_failed", "unknown"),
    null,
  ]) {
    assert.equal(isPlaylistRefreshFailure(value), false);
  }
  assert.equal(
    playlistFailure("spotify_apply", new Error("Spotify plan superseded")),
    "playlist_worker_failed stage=spotify_apply reason=spotify_plan_superseded",
  );
  assert.equal(
    playlistFailure("spotify_discovery", { code: "SPOTIFY_DISCOVERY_EMPTY" }),
    "playlist_worker_failed stage=spotify_discovery reason=spotify_discovery_empty",
  );
  assert.equal(
    playlistFailure("setup", null),
    "playlist_worker_failed stage=setup reason=unclassified",
  );
});

for (const reason of [
  "spotify_unauthorized",
  "spotify_rate_limited",
  "spotify_not_found",
  "spotify_rejected_403",
  "spotify_rejected_502",
  "spotify_unreachable",
  "playlist_lease_refused",
]) {
  test(`Spotify rejection ${reason} is a named refresh failure without provider text`, () => {
    for (const stage of ["spotify_discovery", "spotify_apply"]) {
      const line = playlistFailure(stage, {
        stderr: `private URL token\n${reason} private reply\n${reason}\n`,
      });
      assert.equal(line, `playlist_worker_failed stage=${stage} reason=${reason}`);
      assert.equal(isPlaylistRefreshFailure(line), true);
    }
  });
}

for (const [stage, reason, cause] of [
  ["youtube_apply", "youtube_credentials_missing", "login"],
  ["youtube_apply", "youtube_unauthorized", "login"],
  ["youtube_discovery", "youtube_search_unavailable", "failed"],
  ["spotify_discovery", "playlist_no_eligible_artist", "tooFewSongs"],
]) {
  test(`the worker reason ${reason} is a named refresh failure with a cause`, () => {
    const line = playlistFailure(stage, { stderr: `private path\n${reason}\n` });
    assert.equal(line, `playlist_worker_failed stage=${stage} reason=${reason}`);
    assert.equal(isPlaylistRefreshFailure(line), true);
    assert.equal(playlistFailureCause(line), cause);
  });
}

test("malformed pre-write owned discovery preserves its retryable diagnostic", () => {
  const reason = "youtube_invalid_owned_discovery_id";
  assert.equal(youtubeHoldReasons.includes(reason), false);
  for (const lines of [
    [reason, "youtube_reconciliation_required"],
    ["youtube_reconciliation_required", reason],
  ]) {
    const line = playlistFailure("youtube_apply", { stderr: lines.join("\n") });
    assert.equal(line, `playlist_worker_failed stage=youtube_apply reason=${reason}`);
    assert.equal(isPlaylistRefreshFailure(line), true);
  }
});

for (const reason of youtubeHoldReasons) {
  test(`specific hold diagnostic ${reason} survives the generic marker`, () => {
    for (const lines of [
      [reason, "youtube_reconciliation_required"],
      ["youtube_reconciliation_required", reason],
    ]) {
      const line = playlistFailure("youtube_apply", {
        stderr: ["private URL token", ...lines, reason + " private secret"].join("\n"),
      });
      assert.equal(line, `playlist_worker_failed stage=youtube_apply reason=${reason}`);
      assert.equal(isPlaylistRefreshFailure(line), true);
    }
  });
}

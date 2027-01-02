export type PlaylistStage =
  | "setup"
  | "spotify_discovery"
  | "spotify_apply"
  | "spotify_checkpoint"
  | "youtube_discovery"
  | "youtube_apply"
  | "commit";
export const youtubeHoldReasons = [
  "youtube_create_unknown_no_resend",
  "youtube_insert_unknown_no_resend",
  "youtube_metadata_unknown_no_resend",
  "youtube_existing_identity_ambiguous",
  "youtube_owner_ambiguous",
  "youtube_invalid_created_id",
  "youtube_creation_metadata_failed",
];
const reasons = [
  ...youtubeHoldReasons,
  "youtube_invalid_owned_discovery_id",
  "spotify_readback_mismatch",
  "spotify_unauthorized",
  "spotify_rate_limited",
  "spotify_not_found",
  ...[400, 403, 500, 502, 503, 504].map((status) => `spotify_rejected_${status}`),
  "spotify_unreachable",
  "playlist_lease_refused",
  "spotify_plan_superseded",
  "playlist_no_eligible_artist",
  "youtube_song_report_incomplete",
  "playlist_rpc_failed",
  "playlist_rpc_timeout",
  "spotify_discovery_checkpoint",
  "spotify_discovery_empty",
  "spotify_paused",
  "youtube_discovery_checkpoint",
  "youtube_discovery_empty",
  "youtube_search_unavailable",
  "youtube_credentials_missing",
  "youtube_unauthorized",
  "youtube_quota_bound_reached",
  "youtube_time_bound_reached",
  "youtube_reconciliation_required",
  "youtube_provider_quota_exceeded",
  "youtube_provider_rejected_403_quotaExceeded",
  "youtube_provider_rejected_404_videoNotFound",
  "youtube_insert_readback_failed",
  "youtube_metadata_readback_failed",
  "youtube_delete_readback_failed",
  "unclassified",
];
const diagnostic = new RegExp(
  "^playlist_worker_failed stage=(setup|spotify_discovery|spoti" +
    "fy_apply|spotify_checkpoint|youtube_discovery|youtube_apply|" +
    "commit) reason=(" +
    `${reasons.join("|")}` +
    ")$",
);

export function isPlaylistRefreshFailure(value: unknown): boolean {
  return (
    typeof value === "string" &&
    diagnostic.test(value) &&
    playlistFailureCause(value) !== "waiting" &&
    !value.endsWith("reason=spotify_plan_superseded")
  );
}

/** The visitor and operator texts depend on this cause, not on the single reasons. */
export type PlaylistFailureCause =
  "waiting" | "providerLimit" | "tooFewSongs" | "identity" | "login" | "failed";
const causes: Record<string, PlaylistFailureCause> = {
  spotify_discovery_checkpoint: "waiting",
  youtube_discovery_checkpoint: "waiting",
  spotify_rate_limited: "providerLimit",
  spotify_paused: "providerLimit",
  youtube_time_bound_reached: "waiting",
  youtube_quota_bound_reached: "providerLimit",
  youtube_provider_quota_exceeded: "providerLimit",
  youtube_provider_rejected_403_quotaExceeded: "providerLimit",
  spotify_discovery_empty: "tooFewSongs",
  youtube_discovery_empty: "tooFewSongs",
  youtube_provider_rejected_404_videoNotFound: "tooFewSongs",
  playlist_no_eligible_artist: "tooFewSongs",
  ...Object.fromEntries(youtubeHoldReasons.map((reason) => [reason, "identity"])),
  youtube_invalid_owned_discovery_id: "identity",
  youtube_reconciliation_required: "identity",
  spotify_unauthorized: "login",
  youtube_credentials_missing: "login",
  youtube_unauthorized: "login",
};

export function playlistFailureCause(value: unknown): PlaylistFailureCause {
  const reason = typeof value === "string" ? diagnostic.exec(value)?.[2] : undefined;
  return causes[reason ?? ""] ?? "failed";
}

/** Closed vocabulary: provider messages, URLs, bodies and secrets stay private. */
export function playlistFailure(stage: PlaylistStage, error: unknown): string {
  const failure = error as {
    stderr?: unknown;
    message?: unknown;
    playlistRpcTimedOut?: unknown;
  } | null;
  const lines = typeof failure?.stderr === "string" ? failure.stderr.split("\n") : [];
  const code = (error as { code?: unknown } | null)?.code;
  const reason =
    code === "YOUTUBE_DISCOVERY_CHECKPOINT" ||
    code === "SPOTIFY_DISCOVERY_CHECKPOINT" ||
    code === "SPOTIFY_DISCOVERY_EMPTY" ||
    code === "YOUTUBE_SONG_REPORT_INCOMPLETE" ||
    code === "SPOTIFY_PAUSED"
      ? code.toLowerCase()
      : failure?.message === "Spotify plan superseded"
        ? "spotify_plan_superseded"
        : (lines.findLast((line) => youtubeHoldReasons.includes(line)) ??
          lines.findLast((line) => line === "youtube_invalid_owned_discovery_id") ??
          lines.findLast(
            (line) =>
              reasons.includes(line) && !["playlist_rpc_failed", "unclassified"].includes(line),
          ) ??
          (failure?.playlistRpcTimedOut === true
            ? "playlist_rpc_timeout"
            : (lines.findLast((line) => reasons.includes(line)) ?? "unclassified")));
  return `playlist_worker_failed stage=${stage} reason=${reason}`;
}

/** The run ended early with saved progress, and the next one continues it. This is not a failure. */
export function isSavedProgress(error: unknown) {
  return playlistFailureCause(playlistFailure("setup", error)) === "waiting";
}

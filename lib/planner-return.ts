import { playlistDepths, type PlaylistDepth } from "./playlist-depth";

// Kept in the tab while the visitor signs in with Google or connects Spotify on another site.
const depthKey = "loud-weekend-playlist-return-depth";

export function rememberPlaylistDepth(depth: PlaylistDepth) {
  try {
    sessionStorage.setItem(depthKey, depth);
  } catch {
    // Recovery links remain usable without session storage.
  }
}

/** Whether the visitor left the playlist page for another site and has not opened it again. */
export function leftPlaylistPage() {
  try {
    return sessionStorage.getItem(depthKey) !== null;
  } catch {
    return false;
  }
}

export function takePlaylistDepth() {
  try {
    const saved = sessionStorage.getItem(depthKey);
    sessionStorage.removeItem(depthKey);
    return playlistDepths.find((value) => value === saved);
  } catch {
    // The current in-tab selection still works when browser storage is unavailable.
  }
}

/** The result of a Spotify connection. It leaves the address, so that a reload does not repeat it. */
export function takeSpotifyOutcome() {
  const url = new URL(window.location.href);
  const outcome = url.searchParams.get("spotify");
  if (outcome) {
    url.searchParams.delete("spotify");
    window.history.replaceState(window.history.state, "", url);
  }
  return outcome;
}

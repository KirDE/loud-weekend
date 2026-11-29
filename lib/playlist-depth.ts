export const playlistDepths = ["quick", "preview", "recent", "deep"] as const;
export type PlaylistDepth = (typeof playlistDepths)[number];

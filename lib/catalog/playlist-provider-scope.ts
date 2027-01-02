import type { JsonValue } from "@prisma/orm-postgres/contract-builder";

export const playlistProviders = ["spotify", "youtube_music"] as const;
export type PlaylistProvider = (typeof playlistProviders)[number];

/** The providers that a publication asks for. Without a list it asks for both. */
export function requestedProviders(evidence: JsonValue | null): PlaylistProvider[] {
  const values = (evidence as { providers?: unknown } | null)?.providers;
  if (values === undefined) return [...playlistProviders];
  if (
    !Array.isArray(values) ||
    !values.length ||
    values.some((p) => p !== "spotify" && p !== "youtube_music")
  )
    throw Error("Invalid publication provider scope");
  return [...new Set(values)] as PlaylistProvider[];
}

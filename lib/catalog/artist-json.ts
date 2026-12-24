import { z } from "zod";
import type { ArtistProfile } from "../domain/artist.ts";

// Artist.freshness and Artist.recentSetlists are JSON columns: the database accepts any
// shape, so an incomplete value becomes missing optional data instead of a page error.
const interval = z.object({
  checkedAt: z.string(),
  refreshAfter: z.string(),
  cadenceDays: z.number(),
});
const freshness = z.object({ profile: interval, music: interval, setlists: interval });
const setlist = z.object({ date: z.string(), venue: z.string(), url: z.string() });

export function artistFreshness(value: unknown): ArtistProfile["freshness"] {
  return freshness.safeParse(value).data;
}

export function artistSetlists(value: unknown): ArtistProfile["recentSetlists"] {
  return Array.isArray(value) ? value.filter((item) => setlist.safeParse(item).success) : [];
}

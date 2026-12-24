import { z } from "zod";
import type { ArtistProfile } from "../domain/artist.ts";

// Artist.recentSetlists is a JSON column: the database accepts any shape, so an
// incomplete value becomes missing optional data instead of a page error.
const setlist = z.object({ date: z.string(), venue: z.string(), url: z.string() });

export function artistSetlists(value: unknown): ArtistProfile["recentSetlists"] {
  return Array.isArray(value) ? value.filter((item) => setlist.safeParse(item).success) : [];
}

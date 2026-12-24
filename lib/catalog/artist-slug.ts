import { createHash } from "node:crypto";
import { plainLetters } from "../plain-letters.ts";
import type { AliasArtist } from "./artist-aliases.ts";

/** The address of a new artist, or "" for a name without a letter or digit in any script. */
export function artistSlug(name: string) {
  // Only the accents of European scripts go; signs that spell a Japanese or Indic word stay.
  const folded = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const slug = folded
    .replace(/[^a-z0-9]/g, (letter) => plainLetters[letter] ?? "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug) return slug;
  // A mark needs a letter before it: some emoji end with an invisible one.
  const words = folded.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu);
  if (!words) return "";
  return `artist-${createHash("sha256").update(words.join("-")).digest("hex").slice(0, 8)}`;
}

/**
 * Addresses that a new artist cannot take. An artist owns the stored address and those of its
 * names, because a stored address can be older than the present rule.
 */
export function artistSlugOwners<T extends Omit<AliasArtist, "id">>(artists: readonly T[]) {
  const owners = new Map<string, T>();
  for (const artist of artists)
    for (const name of [artist.name, ...artist.aliases]) owners.set(artistSlug(name), artist);
  for (const artist of artists) owners.set(artist.slug, artist);
  owners.delete("");
  return owners;
}

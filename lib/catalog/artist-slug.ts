import { createHash } from "node:crypto";
import { plainLetters } from "../plain-letters.ts";

/** The words of a name in its own script, joined by "-", or "" without a letter or digit. */
export function artistWords(name: string) {
  // Only the accents of European scripts go; signs that spell a Japanese or Indic word stay.
  const folded = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, (letter) => plainLetters[letter] ?? letter);
  // A mark needs a letter before it: some emoji end with an invisible one.
  return (folded.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu) ?? []).join("-");
}

/** The Latin letters and digits of a name for an address, or "" if it has none. */
export const latinSlug = (name: string) =>
  artistWords(name)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/** The address of a new artist, or "" for a name without a letter or digit in any script. */
export function artistSlug(name: string) {
  const words = artistWords(name);
  const slug = latinSlug(name);
  if (slug || !words) return slug;
  return `artist-${createHash("sha256").update(words).digest("hex").slice(0, 8)}`;
}

import { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { reviewedLineupNameConflicts } from "../../catalog/publication.ts";
import type { RosterProofArtist } from "./review-lineup-plan.ts";

// Keep the reply within the limits that the review client checks.
const MAX_LISTED = 8;
const display = (name: string) =>
  name
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 200);

/** List the credits that have no unique canonical owner and cannot create a new artist either. */
export function rosterNameConflicts(names: string[], artists: RosterProofArtist[]) {
  const owners = artistAliasIndex(artists, { orthography: true });
  const ambiguous = new Set(
    artists.filter(({ identityState }) => identityState === "AMBIGUOUS").map(({ id }) => id),
  );
  const conflicts = [
    ...names
      .map((name) => ({ name, artists: owners(name) }))
      .filter(({ artists: [first, second] }) => second || (first && ambiguous.has(first.id))),
    ...reviewedLineupNameConflicts(
      names.filter((name) => !owners(name).length),
      artists,
    ),
  ];
  return {
    nameConflictCount: conflicts.length,
    nameConflicts: conflicts.slice(0, MAX_LISTED).map((conflict) => ({
      name: display(conflict.name),
      artists: conflict.artists
        .slice(0, MAX_LISTED)
        .map(({ id, name }) => ({ id, name: display(name) })),
    })),
  };
}

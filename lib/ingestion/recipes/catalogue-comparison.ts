import type { RecipeCatalogueContext } from "./catalogue-context.ts";
import { normalizeRecipeText, type diagnoseRecipeReplay } from "./replay.ts";

type Observations = ReturnType<typeof diagnoseRecipeReplay>["observations"];
type NameComparison = { name: string } & (
  { status: "uniqueInRoster"; artistId: string } | { status: "notInRoster" | "ambiguousInRoster" }
);

function compareLineup(names: string[] | undefined, context: RecipeCatalogueContext) {
  if (!names) return { status: "notObserved" as const };
  if (context.version === 1) return { status: "baselineUnavailable" as const };

  // These are exact text matches within the pinned roster, not global identity resolution.
  const roster = new Map<string, string | null>();
  for (const { artistId, artist } of context.lineup) {
    for (const spelling of [artist.name, ...artist.aliases]) {
      const key = normalizeRecipeText(spelling);
      if (!key) continue;
      const previous = roster.get(key);
      if (previous === undefined) roster.set(key, artistId);
      else if (previous !== artistId) roster.set(key, null);
    }
  }

  return {
    status: "compared" as const,
    names: names.map((name): NameComparison => {
      const id = roster.get(normalizeRecipeText(name));
      if (id === undefined) return { name, status: "notInRoster" };
      return id === null
        ? { name, status: "ambiguousInRoster" }
        : { name, status: "uniqueInRoster", artistId: id };
    }),
  };
}

function compareOrganizer(name: string | undefined, baseline: string | null) {
  if (name === undefined) return { status: "notObserved" as const };
  if (!baseline || !normalizeRecipeText(baseline))
    return { status: "baselineUnavailable" as const };
  return {
    status:
      normalizeRecipeText(name) === normalizeRecipeText(baseline)
        ? ("sameText" as const)
        : ("differentText" as const),
  };
}

/** Offline text diagnostics only. A missing name is neither a deletion nor a proposed new artist. */
export function compareRecipeCatalogue(
  observations: Observations,
  context: RecipeCatalogueContext,
) {
  return {
    version: 1 as const,
    lineup: compareLineup(observations.lineup?.value, context),
    organizerName: compareOrganizer(observations.organizerName?.value, context.organizerName),
  };
}

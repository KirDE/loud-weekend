import type { replayRecipe } from "./replay.ts";

type Lineup = ReturnType<typeof replayRecipe>["observations"]["lineup"];

export function isDirectLineupSource(source: {
  fetchUrl: string | null;
  followLinkPattern: string | null;
  requestHeaders: unknown;
}) {
  return (
    source.fetchUrl === null && source.followLinkPattern === null && source.requestHeaders === null
  );
}

export function verifyScopedLineupInterval(
  lineup: Lineup,
  entryUrl: string,
  edition: { startDate: string | null; endDate: string | null },
) {
  if (!lineup?.interval || !edition.startDate || !edition.endDate)
    return { status: "blocked" as const, reason: "recipeEditionDatesUnproven" as const };
  if (lineup.evidence.url !== entryUrl)
    return { status: "blocked" as const, reason: "lineupPageMismatch" as const };
  const { interval } = lineup;
  if (interval.startDate !== edition.startDate || interval.endDate !== edition.endDate)
    return { status: "blocked" as const, reason: "recipeEditionDatesMismatch" as const };
  return { status: "matched" as const, interval };
}

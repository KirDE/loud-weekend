import type { LineupObservation } from "./replay.ts";

export function verifyScopedLineupInterval(
  lineup: LineupObservation | undefined,
  entryUrl: string,
  edition: { startDate: string | null; endDate: string | null },
) {
  if (!lineup || !edition.startDate || !edition.endDate)
    return { status: "blocked" as const, reason: "recipeEditionDatesUnproven" as const };
  if (lineup.evidence.url !== entryUrl)
    return { status: "blocked" as const, reason: "lineupPageMismatch" as const };
  const { interval } = lineup;
  if (interval.startDate !== edition.startDate || interval.endDate !== edition.endDate)
    return { status: "blocked" as const, reason: "recipeEditionDatesMismatch" as const };
  return { status: "matched" as const, interval };
}

import type { PrismaClient } from "@prisma/client";
import { z } from "zod";

/** The `OperationalState` row with the last report of the search. */
export const festivalSearchKey = "festival-suggestions";

/** Every festival has exactly one of them. docs/festival-suggestions.md has the rules. */
export const festivalOutcomes = [
  "new",
  "known",
  "rejected",
  "waiting",
  "deferred",
  "ended",
  "belowThreshold",
  "noOfficialSite",
  "silent",
  "unreadable",
] as const;
export type FestivalOutcome = (typeof festivalOutcomes)[number];

/** Only what the console shows. The checks of the official pages stay on the server. */
const lastSearch = z.object({
  finishedAt: z.iso.datetime(),
  counts: z.record(z.enum(festivalOutcomes), z.int().nonnegative()),
});
export type LastFestivalSearch = z.infer<typeof lastSearch>;

/** The result of the last search that was not a dry run, or null. */
export async function readLastFestivalSearch(db: Pick<PrismaClient, "operationalState">) {
  const state = await db.operationalState.findUnique({ where: { key: festivalSearchKey } });
  return lastSearch.safeParse(state?.payload).data ?? null;
}

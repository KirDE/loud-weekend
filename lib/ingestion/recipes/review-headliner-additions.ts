import type { artistAliasIndex } from "../../catalog/artist-aliases.ts";
import { finalLineupBlocksAdditions, type LineupPlanningBaseline } from "./review-lineup-plan.ts";

const blocked = <T extends string>(reason: T) => ({ status: "blocked" as const, reason });

/** Shared additive billing rules; the caller owns the provenance and scope of the identity index. */
export function planHeadlinerAdditions(
  items: readonly { value: string }[],
  ordinaryLabels: readonly string[],
  baseline: LineupPlanningBaseline,
  lookup: ReturnType<typeof artistAliasIndex>,
) {
  const roster = new Map(baseline.lineup.map((entry) => [entry.artistId, entry]));
  if (roster.size !== baseline.lineup.length) return blocked("ambiguousFrozenRoster");
  const ordinaryIds = new Set(ordinaryLabels.flatMap((label) => lookup(label).map(({ id }) => id)));
  const additions: string[] = [];
  const seen = new Set<string>();
  for (const { value } of items) {
    const owners = lookup(value);
    if (owners.length !== 1) return blocked("headlinerIdentityNotEstablished");
    const [{ id }] = owners;
    if (seen.has(id) || ordinaryIds.has(id)) return blocked("ambiguousHeadlinerBilling");
    seen.add(id);
    const existing = roster.get(id);
    if (!existing) additions.push(id);
    else if (existing.status !== "ANNOUNCED" || existing.billing !== "HEADLINER")
      return blocked("headlinerChangeRequiresReview");
  }
  if (additions.length && finalLineupBlocksAdditions(baseline))
    return blocked("finalLineupRequiresReview");
  return {
    status: additions.length ? ("additions" as const) : ("noChanges" as const),
    additions,
  };
}

import { artistAliasIndex, type AliasArtist } from "../../catalog/artist-aliases.ts";
import type { LineupPlanningBaseline } from "./review-lineup-plan.ts";
import type { diagnoseRecipeReplay } from "./replay.ts";

type Preview = ReturnType<typeof diagnoseRecipeReplay>;
type Field = "headliners" | "lineup";
const billingByField = { headliners: "HEADLINER", lineup: "LINEUP" } as const;
const fields = ["headliners", "lineup"] as const;
const blocked = <Reason extends string>(reason: Reason) => ({ status: "blocked" as const, reason });

/** Match announced membership only, keeping canonical billing and positions from the frozen roster. */
export function compareGroupedLineup(
  preview: Preview,
  edition: { startDate?: string; endDate?: string },
  lineup: LineupPlanningBaseline["lineup"],
  artists: AliasArtist[],
) {
  const { headliners, lineup: ordinary } = preview.observations;
  if (!preview.requiredCollectionComplete || !headliners?.groupedLineup || !ordinary?.groupedLineup)
    return blocked("groupedLineupUnproven");
  if (
    !edition.startDate ||
    !edition.endDate ||
    [headliners, ordinary].some(
      ({ interval }) =>
        !interval ||
        interval.startDate !== edition.startDate ||
        interval.endDate !== edition.endDate,
    )
  )
    return blocked("groupedLineupDatesChanged");
  const byAlias = artistAliasIndex(artists);
  const canonical = lineup.filter(({ status }) => status === "ANNOUNCED");
  const byId = new Map(canonical.map((row) => [row.artistId, row]));
  const positionsByBilling = new Set(
    canonical.map(({ billing, position }) => billing + ":" + position),
  );
  if (byId.size !== canonical.length || positionsByBilling.size !== canonical.length)
    return blocked("groupedLineupBaselineAmbiguous");
  const proof = { headliners: headliners.groupedLineup, lineup: ordinary.groupedLineup };
  const observed: Record<Field, string[]> = { headliners: [], lineup: [] };
  const seen = new Set<string>();
  for (const field of fields) {
    for (const { value } of proof[field].items) {
      const owners = byAlias(value);
      if (owners.length !== 1 || seen.has(owners[0].id))
        return blocked("groupedLineupIdentityUnproven");
      const id = owners[0].id;
      const row = byId.get(id);
      if (!row) return blocked("groupedLineupMembershipChanged");
      if (row.billing !== billingByField[field]) return blocked("groupedLineupBillingChanged");
      seen.add(id);
      observed[field].push(id);
    }
  }
  if (seen.size !== byId.size) return blocked("groupedLineupMembershipChanged");
  const positions = (billing: (typeof billingByField)[Field]) =>
    canonical
      .filter((row) => row.billing === billing)
      .sort((left, right) => left.position - right.position)
      .map(({ artistId }) => artistId);
  return {
    status: "noChanges" as const,
    observed,
    canonical: { headliners: positions("HEADLINER"), lineup: positions("LINEUP") },
  };
}

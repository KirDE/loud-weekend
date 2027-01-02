import { readPublicTicketStatus } from "./catalog/day-ticket-evidence.ts";
import type { Database } from "./database.ts";
import type { Festival } from "./domain/festival.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "./ingestion/edition-lifecycle-proposal-store.ts";

/** Public catalogue facts that help a member to vote; they contain nothing about the trip. */
export type GroupTripFestivalFacts = Pick<
  Festival,
  | "name"
  | "officialUrl"
  | "city"
  | "countryCode"
  | "startDate"
  | "endDate"
  | "ticketStatus"
  | "ticketsUrl"
  | "editionLifecycle"
>;

const festivalFields = ["name", "officialUrl", "city", "countryCode"] as const;

/** Dates and an approved pause must come from one snapshot. The trip transaction cannot provide it:
 * after waiting for the trip lock it has to see the grants that were committed meanwhile. */
export function readGroupTripFestivals(database: Database, editionIds: string[]) {
  return database.transaction(
    async (tx) => {
      const rows = await tx.orm.public.FestivalEdition.where((edition) => edition.id.in(editionIds))
        .select("id", "year", "startDate", "endDate", "ticketStatus", "ticketsUrl", "recordState")
        .include("festival", (festival) => festival.select("slug", ...festivalFields))
        .include("archivedFestival", (festival) => festival.select(...festivalFields))
        .all();
      const editions = rows.map((row) => ({ ...row, festival: row.festival! }));
      const current = editions.filter(({ recordState }) => recordState === "CURRENT");
      const lifecycles = await readApprovedEditionLifecyclesInSnapshot(
        tx,
        current.map(({ id }) => id),
      );
      const ticketStatusOf = await readPublicTicketStatus(tx, current);
      return new Map(
        editions.map((edition): [string, GroupTripFestivalFacts] => {
          const festival = edition.archivedFestival ?? edition.festival;
          // As on the edition page, only a current edition makes a ticket claim.
          const isCurrent = edition.recordState === "CURRENT";
          return [
            edition.id,
            {
              name: festival.name,
              officialUrl: festival.officialUrl,
              city: festival.city ?? undefined,
              countryCode: festival.countryCode,
              startDate: edition.startDate ?? undefined,
              endDate: edition.endDate ?? undefined,
              ticketStatus: isCurrent ? ticketStatusOf(edition) : "unknown",
              ticketsUrl: (isCurrent && edition.ticketsUrl) || undefined,
              editionLifecycle: lifecycles.get(edition.id),
            },
          ];
        }),
      );
    },
    { isolationLevel: "RepeatableRead" },
  );
}

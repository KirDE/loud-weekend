import type { PrismaClient } from "@prisma/client";
import type { Festival } from "./domain/festival.ts";
import { readApprovedEditionLifecyclesInSnapshot } from "./ingestion/edition-lifecycle-proposal-store.ts";

/** Public catalogue facts that help a member to vote; they contain nothing about the trip. */
export type GroupTripFestivalFacts = Pick<
  Festival,
  | "officialUrl"
  | "city"
  | "countryCode"
  | "startDate"
  | "endDate"
  | "ticketStatus"
  | "ticketsUrl"
  | "editionLifecycle"
>;

const dateOnly = (date: Date | null) => date?.toISOString().slice(0, 10);

/** Dates and an approved pause must come from one snapshot. The trip transaction cannot provide it:
 * after waiting for the trip lock it has to see the grants that were committed meanwhile. */
export function readGroupTripFestivals(db: PrismaClient, editionIds: string[]) {
  return db.$transaction(
    async (tx) => {
      const editions = await tx.festivalEdition.findMany({
        where: { id: { in: editionIds } },
        select: {
          id: true,
          startDate: true,
          endDate: true,
          ticketStatus: true,
          ticketsUrl: true,
          recordState: true,
          festival: { select: { officialUrl: true, city: true, countryCode: true } },
        },
      });
      const current = editions.filter(({ recordState }) => recordState === "CURRENT");
      const lifecycles = await readApprovedEditionLifecyclesInSnapshot(
        tx,
        current.map(({ id }) => id),
      );
      return new Map(
        editions.map((edition): [string, GroupTripFestivalFacts] => {
          const { festival, ticketStatus } = edition;
          // As on the edition page, only a current edition makes a ticket claim.
          const isCurrent = edition.recordState === "CURRENT";
          return [
            edition.id,
            {
              officialUrl: festival.officialUrl,
              city: festival.city ?? undefined,
              countryCode: festival.countryCode,
              startDate: dateOnly(edition.startDate),
              endDate: dateOnly(edition.endDate),
              ticketStatus: isCurrent
                ? (ticketStatus.toLowerCase() as Lowercase<typeof ticketStatus>)
                : "unknown",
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

import type { Prisma, TicketStatus } from "@prisma/client";
import { editionKey } from "./freshness.ts";

// A check at least every three days renews the evidence; the fourth day covers a late run.
const maxEvidenceAgeMs = 4 * 86_400_000;

type StoredEdition = { year: number; ticketStatus: TicketStatus; festival: { slug: string } };

/**
 * Turn stored ticket states into public ones. A sale of day tickets needs current official evidence:
 * a source that fails or withholds its result keeps the stored state, but proves only the sold-out pass.
 */
export async function readPublicTicketStatus(
  tx: Pick<Prisma.TransactionClient, "ingestionEvidence">,
  editions: readonly StoredEdition[],
  now = new Date(),
) {
  const claimed = editions.filter(({ ticketStatus }) => ticketStatus === "DAY_TICKETS_ONLY");
  const since = new Date(now.getTime() - maxEvidenceAgeMs);
  const evidence = claimed.length
    ? await tx.ingestionEvidence.findMany({
        where: {
          field: "ticketStatus",
          observedValue: { equals: "day_tickets_only" },
          observedAt: { gte: since },
          candidate: {
            OR: claimed.map(({ festival, year }) => ({
              festivalSlug: festival.slug,
              sourceYear: year,
            })),
            createdAt: { gte: since },
            reviewState: { not: "REJECTED" },
          },
        },
        select: { candidate: { select: { festivalSlug: true, sourceYear: true } } },
      })
    : [];
  const proven = new Set(
    evidence.map(({ candidate }) => editionKey(candidate.festivalSlug, candidate.sourceYear!)),
  );
  return ({ festival, year, ticketStatus }: StoredEdition) =>
    ticketStatus === "DAY_TICKETS_ONLY" && !proven.has(editionKey(festival.slug, year))
      ? "sold_out"
      : (ticketStatus.toLowerCase() as Lowercase<TicketStatus>);
}

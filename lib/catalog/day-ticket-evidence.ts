import { and, or } from "@prisma/orm-postgres/orm-client";
import type { EnumValue, DatabaseReader } from "../database.ts";
import { editionKey } from "./freshness.ts";

// A check at least every three days renews the evidence; the fourth day covers a late run.
const maxEvidenceAgeMs = 4 * 86_400_000;

type TicketStatus = EnumValue<"TicketStatus">;
type StoredEdition = { year: number; ticketStatus: TicketStatus; festival: { slug: string } };

/**
 * Turn stored ticket states into public ones. A sale of day tickets needs current official evidence:
 * a source that fails or withholds its result keeps the stored state, but proves only the sold-out pass.
 */
export async function readPublicTicketStatus(
  tx: DatabaseReader,
  editions: readonly StoredEdition[],
  now = new Date(),
) {
  const claimed = editions.filter(({ ticketStatus }) => ticketStatus === "DAY_TICKETS_ONLY");
  const since = new Date(now.getTime() - maxEvidenceAgeMs);
  const evidence = claimed.length
    ? await tx.orm.public.IngestionEvidence.where((row) =>
        and(
          row.field.eq("ticketStatus"),
          tx.raw.sql`${row.observedValue} = '"day_tickets_only"'::jsonb`.returns("pg/bool@1"),
          row.observedAt.gte(since),
          row.candidate.some((candidate) =>
            and(
              or(
                ...claimed.map(({ festival, year }) =>
                  and(candidate.festivalSlug.eq(festival.slug), candidate.sourceYear.eq(year)),
                ),
              ),
              candidate.createdAt.gte(since),
              candidate.reviewState.neq("REJECTED"),
            ),
          ),
        ),
      )
        .select("id")
        .include("candidate", (candidate) => candidate.select("festivalSlug", "sourceYear"))
        .all()
    : [];
  const proven = new Set(
    evidence.map(({ candidate }) => editionKey(candidate!.festivalSlug, candidate!.sourceYear!)),
  );
  return ({ festival, year, ticketStatus }: StoredEdition) =>
    ticketStatus === "DAY_TICKETS_ONLY" && !proven.has(editionKey(festival.slug, year))
      ? "sold_out"
      : (ticketStatus.toLowerCase() as Lowercase<TicketStatus>);
}

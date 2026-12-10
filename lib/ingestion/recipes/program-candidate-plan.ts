import type { Prisma } from "@prisma/client";
import type { Festival } from "../../domain/festival.ts";
import { notificationEventsForChanges } from "../notification-events.ts";
import { evaluateCandidate } from "../policy.ts";
import type { FestivalCandidate } from "../types.ts";
import type { RecipeCatalogueContext } from "./catalogue-context.ts";

type Baseline = Extract<RecipeCatalogueContext, { version: 4 | 5 }>;
const lower = <Status extends string>(value: Status) => value.toLowerCase() as Lowercase<Status>;

/** Reconcile the original candidate with the edition and identity projection used by ingestion. */
export async function planProgramCandidate(
  tx: Prisma.TransactionClient,
  baseline: Baseline,
  candidate: FestivalCandidate,
  reviewOnly = false,
) {
  if (candidate.city !== undefined && baseline.version !== 5)
    return { status: "blocked" as const, reason: "missingBaseline" as const };
  const festival = await tx.festival.findUnique({
    where: { id: baseline.festivalId, slug: candidate.festivalSlug },
    select: {
      slug: true,
      name: true,
      country: true,
      countryCode: true,
      city: baseline.version === 5,
      officialUrl: true,
      updatedAt: true,
      genres: true,
    },
  });
  if (!festival || (baseline.version === 5 && festival.city !== baseline.city))
    return { status: "blocked" as const, reason: "catalogueChanged" as const };
  const artists = await tx.artist.findMany({
    select: { id: true, slug: true, name: true, aliases: true, identityState: true },
  });
  const announced = baseline.lineup.filter(({ status }) => status === "ANNOUNCED");
  const current: Festival = {
    ...festival,
    city: baseline.version === 5 ? (baseline.city ?? undefined) : undefined,
    updatedAt: festival.updatedAt.toISOString(),
    editionYear: baseline.year,
    startDate: baseline.startDate ?? undefined,
    endDate: baseline.endDate ?? undefined,
    status: lower(baseline.status),
    completeness: lower(baseline.completeness),
    ticketStatus: lower(baseline.tickets.ticketStatus),
    ticketsUrl: baseline.tickets.ticketsUrl ?? undefined,
    headliners: announced
      .filter(({ billing }) => billing === "HEADLINER")
      .map(({ artist }) => artist.name),
    lineup: announced
      .filter(({ billing }) => billing === "LINEUP")
      .map(({ artist }) => artist.name),
  };
  const result = evaluateCandidate(current, candidate, artists);
  if (reviewOnly && result.changes.length && !result.reviewReasons.length)
    result.reviewReasons.push("The approved source scope requires review of changes");
  if (reviewOnly) result.publishable = false;
  const cityChange = result.changes.find(({ field }) => field === "city");
  if (cityChange) {
    const reason = "The festival city is shared across editions and requires protected review";
    cityChange.reviewRequired = true;
    cityChange.reason = reason;
    result.publishable = false;
    if (!result.reviewReasons.includes(reason)) result.reviewReasons.push(reason);
  }
  // Navigation alone does not establish that ordinary admission is on sale.
  const notificationChanges =
    candidate.ticketStatus === "available"
      ? result.changes
      : result.changes.filter(({ kind }) => kind !== "tickets_changed");
  return {
    status: "planned" as const,
    result,
    artists,
    notificationEvents: notificationEventsForChanges(
      current,
      notificationChanges,
      result.fetchedAt,
    ),
  };
}

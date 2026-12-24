import type { LineupBilling, Prisma } from "@prisma/client";
import { catalogueConflict, invalidValues } from "../admin-request-error";

const isoDate = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;

/** Read what a draft replaces, in the form that publishAdminFestivalChange compares on approval. */
export async function prepareFestivalDraft(
  tx: Prisma.TransactionClient,
  slug: string,
  values: Record<string, unknown>,
) {
  const festival = await tx.festival.findUnique({
    where: { slug },
    include: {
      editions: {
        where: { recordState: "CURRENT" },
        include: {
          lineup: {
            where: { status: "ANNOUNCED" },
            orderBy: { position: "asc" },
            select: { billing: true, artist: { select: { name: true } } },
          },
        },
      },
    },
  });
  if (!festival) return null;
  if (festival.editions.length !== 1)
    throw catalogueConflict("Select a festival with exactly one current edition");
  const [edition] = festival.editions;
  const roster = (billing: LineupBilling) =>
    edition.lineup.filter((entry) => entry.billing === billing).map(({ artist }) => artist.name);
  const current: Record<string, unknown> = {
    name: festival.name,
    city: festival.city,
    country: festival.country,
    officialUrl: festival.officialUrl,
    startDate: isoDate(edition.startDate),
    endDate: isoDate(edition.endDate),
    status: edition.status.toLowerCase(),
    ticketStatus: edition.ticketStatus.toLowerCase(),
    ticketsUrl: edition.ticketsUrl,
    headliners: roster("HEADLINER"),
    lineup: roster("LINEUP"),
  };
  return {
    editionId: edition.id,
    editionYear: edition.year,
    changes: Object.entries(values).map(([field, afterValue]) => {
      if (!Object.hasOwn(current, field)) throw invalidValues("Unsupported festival field");
      return { field, beforeValue: current[field], afterValue: afterValue ?? null };
    }),
  };
}

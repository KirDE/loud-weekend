import type { Festival, FestivalEdition, LineupBilling, Prisma } from "@prisma/client";
import { catalogueConflict, invalidValues } from "../admin-request-error";
import { countryList } from "../country-names";
import { isFestivalLink, isRemovalNotice, parseCoordinates, removedActs } from "../festival-input";
import {
  festivalStatus,
  newDatesProblem,
  requiredText,
  storedCoordinates,
  stringList,
  ticketStatus,
} from "./publication";

import { checkAddressChange } from "../ingestion/edition-lifecycle-proposal-store";

const isoDate = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;

/** Check the typed values and return them in the form that the approval publishes. */
function draftValues(
  values: Record<string, unknown>,
  festival: Festival,
  edition: FestivalEdition,
) {
  const { coordinates, ...result } = values;
  for (const field of ["name", "city"] as const)
    if (Object.hasOwn(result, field)) result[field] = requiredText(result[field], field);
  if (Object.hasOwn(result, "status")) festivalStatus(result.status);
  if (Object.hasOwn(result, "ticketStatus")) ticketStatus(result.ticketStatus);
  if (Object.hasOwn(result, "startDate") || Object.hasOwn(result, "endDate")) {
    const problem = newDatesProblem(edition, result);
    if (problem) throw invalidValues(problem);
  }
  for (const field of ["officialUrl", "ticketsUrl", "setlistUrl"] as const)
    if (Object.hasOwn(result, field) && !isFestivalLink(field, result[field]))
      throw invalidValues(
        field === "setlistUrl"
          ? "setlistUrl must be the page of a festival on www.setlist.fm"
          : `${field} must be a complete http or https address without credentials`,
      );
  for (const field of ["headliners", "lineup"] as const)
    if (Object.hasOwn(result, field)) result[field] = stringList(result[field], field);
  if (Object.hasOwn(result, "country")) {
    const country = countryList("en").find(({ code }) => code === result.country);
    if (!country) throw invalidValues("Select the country by its ISO code");
    result.country = country.name;
  }
  if (!Object.hasOwn(values, "coordinates")) return result;
  const point = parseCoordinates(coordinates);
  if (point === undefined) throw invalidValues("Coordinates must be a latitude and a longitude");
  const { city = festival.city, country = festival.country } = result;
  // The review queue shows the coordinates last, after the place that they need.
  return { ...result, coordinates: point && { city, country, ...point } };
}

/** Only the two act lists are arrays. The reviewer sees who leaves a list and the page that says so. */
function removalEvidence(before: unknown, after: unknown, notice: unknown, officialUrl: string) {
  const acts = Array.isArray(before) && Array.isArray(after) ? removedActs(before, after) : [];
  if (!acts.length) return {};
  if (!isRemovalNotice(notice, officialUrl))
    throw invalidValues("Removed acts need a page on the official festival site that confirms it");
  return { evidence: { removal: { acts, noticeUrl: notice.trim() } } };
}

/** Read what a draft replaces, in the form that publishAdminFestivalChange compares on approval. */
export async function prepareFestivalDraft(
  tx: Prisma.TransactionClient,
  slug: string,
  { removalNotice, ...values }: Record<string, unknown>,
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
  await checkAddressChange(tx, edition.id, festival.officialUrl, values.officialUrl);
  const roster = (billing: LineupBilling) =>
    edition.lineup.filter((entry) => entry.billing === billing).map(({ artist }) => artist.name);
  const current: Record<string, unknown> = {
    name: festival.name,
    city: festival.city,
    country: festival.country,
    coordinates: storedCoordinates(festival),
    officialUrl: festival.officialUrl,
    startDate: isoDate(edition.startDate),
    endDate: isoDate(edition.endDate),
    status: edition.status.toLowerCase(),
    ticketStatus: edition.ticketStatus.toLowerCase(),
    ticketsUrl: edition.ticketsUrl,
    setlistUrl: festival.setlistUrl,
    headliners: roster("HEADLINER"),
    lineup: roster("LINEUP"),
  };
  if (!Object.keys(values).length) throw invalidValues("Draft has no fields");
  return {
    editionId: edition.id,
    editionYear: edition.year,
    changes: Object.entries(draftValues(values, festival, edition)).map(([field, afterValue]) => {
      if (!Object.hasOwn(current, field)) throw invalidValues("Unsupported festival field");
      return {
        field,
        beforeValue: current[field],
        afterValue: afterValue ?? null,
        ...removalEvidence(current[field], afterValue, removalNotice, festival.officialUrl),
      };
    }),
  };
}

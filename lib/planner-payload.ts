import type { CatalogSnapshot } from "./catalog/repository";
import type { Festival } from "./domain/festival";
import { packHomeCatalogue } from "./home-payload";
import { budgetTicketReference } from "./trip-budget";

// Everything that a page passes to the browser counts: docs/performance/catalogue-mobile.md#size-of-the-html

function pickFields<Field extends keyof Festival>(
  festivals: readonly Festival[],
  fields: readonly Field[],
) {
  return festivals.map(
    (festival) =>
      Object.fromEntries(
        fields.flatMap((field) =>
          festival[field] === undefined ? [] : [[field, festival[field]]],
        ),
      ) as Pick<Festival, Field>,
  );
}

// The dates, the place and the calendar file. Slug, year, website and notice identify a paused edition.
const planFields = [
  "slug",
  "name",
  "city",
  "country",
  "countryCode",
  "startDate",
  "endDate",
  "editionYear",
  "editionLifecycle",
  "officialUrl",
  "updatedAt",
] as const;

export const planFestivals = (festivals: readonly Festival[]) => pickFields(festivals, planFields);
export type PlanFestival = ReturnType<typeof planFestivals>[number];

export const calendarFestivals = (festivals: readonly Festival[]) =>
  pickFields(festivals, [...planFields, "coordinates", "venue"]);
export type CalendarFestival = ReturnType<typeof calendarFestivals>[number];

export const budgetFestivals = (festivals: readonly Festival[]) =>
  festivals.map((festival) => ({
    slug: festival.slug,
    name: festival.name,
    editionYear: festival.editionYear,
    ticketReference: budgetTicketReference(festival),
  }));
export type BudgetFestival = ReturnType<typeof budgetFestivals>[number];

/** The playlist page: line-ups refer to the artists by position, as on the home page. */
export const playlistCatalogue = ({
  festivals,
  artists,
  discoveryLineups,
}: Pick<CatalogSnapshot, "festivals" | "artists" | "discoveryLineups">) =>
  packHomeCatalogue({
    festivals: pickFields(festivals, [
      "slug",
      "name",
      "headliners",
      "editionYear",
      // Together with the slug and the year these say whether the edition is paused.
      "officialUrl",
      "editionLifecycle",
    ]),
    artists,
    discoveryLineups,
  });

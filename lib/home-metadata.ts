import type { Metadata } from "next";
import type { Festival } from "./domain/festival";
import { cache } from "react";
import { getCatalog } from "./catalog/repository";
import type { SupportedLanguage } from "./catalog/public";
import { sharedSeasonYear } from "./catalog/seasons";
import { festivalNoun } from "./festival-count";
import { packHomeCatalogue } from "./home-payload";

// Share one request-scoped catalogue snapshot between metadata and visible stats.
export const getHomeCatalog = cache(async () => {
  const catalogue = await getCatalog({ includeFreshness: true, includeComparisonTripFacts: true });
  return { ...catalogue, payload: packHomeCatalogue(catalogue) };
});

export function homeMetadata(
  language: SupportedLanguage,
  festivals: readonly Pick<Festival, "editionYear">[],
): Metadata {
  const count = festivals.length;
  const year = sharedSeasonYear(festivals);
  const title = year ? `Loud Weekend ${year}` : "Loud Weekend";
  const descriptions: Record<SupportedLanguage, string> = {
    en:
      `${count}` +
      " European rock and metal " +
      festivalNoun("en", count) +
      ": dates, lineups, tickets, playlists and setlists.",
    de:
      `${count}` +
      " " +
      `${count === 1 ? "europäisches Rock- und Metal-Festival" : "europäische Rock- und Metal-Festivals"}` +
      ": Termine, Line-ups, Tickets, Playlists und Setlists.",
    ru: `${count} рок- и метал-${festivalNoun("ru", count)} Европы: даты, лайнапы, билеты, плейлисты и сетлисты.`,
  };
  const description = descriptions[language];
  return {
    title: year ? title : { absolute: title },
    description,
    openGraph: { title, description, type: "website" },
    twitter: { card: "summary", title, description },
  };
}

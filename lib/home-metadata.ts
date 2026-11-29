import type { Metadata } from "next";
import type { Festival } from "./domain/festival";
import { cache } from "react";
import { getCatalog } from "./catalog/repository";
import type { SupportedLanguage } from "./catalog/public";
import { sharedSeasonYear } from "./catalog/seasons";

// Share one request-scoped catalogue snapshot between metadata and visible stats.
export const getHomeCatalog = cache(async () => {
  const catalogue = await getCatalog({ includeFreshness: true, includeComparisonTripFacts: true });
  const inLineups = new Set(Object.values(catalogue.discoveryLineups.artistSlugsByFestival).flat());
  const matchingArtists = catalogue.artists
    .filter(({ slug }) => inLineups.has(slug))
    .map(({ slug, name }) => ({ slug, name }));
  const suggestionArtists = catalogue.artists.map(({ slug, name, aliases }) => ({
    slug,
    name,
    aliases,
  }));
  // Discovery never renders per-show/day detail. Keep the full edition records
  // server-side for season consumers, but do not serialize their schedules into
  // every home page. Lineups, aliases, comparison facts and freshness stay intact.
  const festivals = catalogue.festivals.map(
    ({ timetable: _timetable, lineupDays: _lineupDays, ...festival }) => festival,
  );
  return { ...catalogue, festivals, matchingArtists, suggestionArtists };
});

export function homeMetadata(
  language: SupportedLanguage,
  festivals: readonly Pick<Festival, "editionYear">[],
): Metadata {
  const count = festivals.length;
  const year = sharedSeasonYear(festivals);
  const title = year ? `Loud Weekend ${year}` : "Loud Weekend";
  const festivalWord = new Intl.PluralRules("ru").select(count);
  const ruNoun =
    festivalWord === "one" ? "фестиваль" : festivalWord === "few" ? "фестиваля" : "фестивалей";
  const descriptions: Record<SupportedLanguage, string> = {
    en:
      `${count}` +
      " European rock and metal " +
      `${count === 1 ? "festival" : "festivals"}` +
      ": dates, lineups, tickets, playlists and setlists.",
    de:
      `${count}` +
      " " +
      `${count === 1 ? "europäisches Rock- und Metal-Festival" : "europäische Rock- und Metal-Festivals"}` +
      ": Termine, Line-ups, Tickets, Playlists und Setlists.",
    ru: `${count} рок- и метал-${ruNoun} Европы: даты, лайнапы, билеты, плейлисты и сетлисты.`,
  };
  const description = descriptions[language];
  return {
    title: year ? title : { absolute: title },
    description,
    openGraph: { title, description, type: "website" },
    twitter: { card: "summary", title, description },
  };
}

import { festivalArtistMatch } from "./discovery-artists.ts";
import type { DiscoveryLineups } from "./discovery-sort.ts";
import type { Festival } from "./domain/festival.ts";
import { editionOnHiatus } from "./edition-lifecycle.ts";
import { festivalDateInterval, festivalEnded } from "./festival-dates.ts";
import { festivalGenres, sharedGenres } from "./festival-discovery.ts";

/** `songs` is missing for a band chosen by hand; `uncertain` marks a band that was found by its name only. */
export type VisitorBand = { slug: string; songs?: number; uncertain?: boolean };

type GenresByArtist = Readonly<Record<string, string[]>>;

// Above this number a band is a favourite, and more songs say nothing about the festival.
const maxSongsPerBand = 10;
// With all genres of a long list, nearly every festival would share some.
const maxVisitorGenres = 5;

const songCount = (band: VisitorBand) => band.songs ?? 1;

/** Each band once, with more songs first. */
function uniqueBands(bands: readonly VisitorBand[]) {
  const unique = new Map<string, VisitorBand>();
  for (const band of bands) {
    const known = unique.get(band.slug);
    unique.set(
      band.slug,
      known
        ? {
            slug: band.slug,
            songs: known.songs === undefined ? band.songs : known.songs + (band.songs ?? 0),
            uncertain: known.uncertain && band.uncertain,
          }
        : band,
    );
  }
  return [...unique.values()].sort(
    (a, b) => songCount(b) - songCount(a) || a.slug.localeCompare(b.slug, "en"),
  );
}

function visitorGenres(bands: ReadonlyMap<string, VisitorBand>, genresByArtist: GenresByArtist) {
  const counts = new Map<string, number>();
  for (const [slug, genres] of Object.entries(genresByArtist)) {
    if (!bands.has(slug)) continue;
    for (const genre of festivalGenres([{ genres }]))
      counts.set(genre, (counts.get(genre) ?? 0) + 1);
  }
  const ranked = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b, "en"));
  return new Set(ranked.slice(0, maxVisitorGenres).map(([genre]) => genre));
}

/** The coming festivals that fit these bands, with the reasons. Rules and order: docs/festival-match.md */
export function festivalsForBands(
  bands: readonly VisitorBand[],
  festivals: readonly Festival[],
  options: {
    lineups: DiscoveryLineups;
    genresByArtist: GenresByArtist;
    /** YYYY-MM-DD */
    today: string;
    locale: string;
  },
) {
  const collator = new Intl.Collator(options.locale, { sensitivity: "base" });
  const bandsBySlug = new Map(uniqueBands(bands).map((band) => [band.slug, band]));
  const bandSlugs = [...bandsBySlug.keys()];
  const genres = visitorGenres(bandsBySlug, options.genresByArtist);
  const ranked = festivals
    .filter((item) => !editionOnHiatus(item) && !festivalEnded(item, options.today))
    .map((festival) => {
      const { known, matched } = festivalArtistMatch(festival, bandSlugs, options.lineups);
      const matchedBands = matched.map((slug) => bandsBySlug.get(slug)!);
      return {
        festival,
        known,
        bands: matchedBands,
        songs: matchedBands.reduce(
          (sum, band) => sum + Math.min(songCount(band), maxSongsPerBand),
          0,
        ),
        sharedGenres: sharedGenres(festival, genres),
        start: festivalDateInterval(festival)?.start.valueOf() ?? Infinity,
      };
    })
    .sort(
      (a, b) =>
        b.bands.length - a.bands.length ||
        b.songs - a.songs ||
        b.sharedGenres.length - a.sharedGenres.length ||
        a.start - b.start ||
        collator.compare(a.festival.name, b.festival.name) ||
        a.festival.slug.localeCompare(b.festival.slug, "en"),
    );
  return {
    matches: ranked.flatMap(({ festival, bands, sharedGenres }) =>
      bands.length ? [{ festival, bands, sharedGenres }] : [],
    ),
    lineupUnknown: ranked.flatMap(({ festival, known, sharedGenres }) =>
      known ? [] : [{ festival, sharedGenres }],
    ),
  };
}

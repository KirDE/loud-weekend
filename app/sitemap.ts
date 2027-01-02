import { hasArchiveRecords } from "@/lib/catalog/browse";
import type { MetadataRoute } from "next";
import { catalogReadLimits } from "@/lib/catalog/read-limits";
import { DatabaseCatalogRepository } from "@/lib/catalog/repository";
import { editionKey, latestDate } from "@/lib/catalog/freshness";
import {
  readSitemapPublications,
  readSitemapTicketOfferApprovals,
} from "@/lib/catalog/sitemap-publications";
import { guideTopics } from "@/lib/festival-guides";
import { festivalOverlapsMonth } from "@/lib/festival-dates";
import { SITE_ORIGIN } from "@/lib/seo";
import { editionOnHiatus } from "@/lib/edition-lifecycle";
import { publicSeasonEditions } from "@/lib/catalog/seasons";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const { database } = await import("@/lib/database");
  const now = new Date();
  const [catalog, publications, tierApprovals] = await database.transaction(
    async (tx) => {
      const catalog = await new DatabaseCatalogRepository(database).readInSnapshot(tx);
      const publications = await readSitemapPublications(tx, now);
      const tierApprovals = await readSitemapTicketOfferApprovals(tx, catalog.festivals, now);
      return [catalog, publications, tierApprovals] as const;
    },
    { isolationLevel: "RepeatableRead", ...catalogReadLimits },
  );
  const { festivals, artists, pastArtists, pastAppearances, editions } = catalog;
  const entries = new Map<string, MetadataRoute.Sitemap[number]>();
  const sharedNames = new Map<string, string | undefined>();
  for (const { slug, sharedName } of publications.values()) {
    sharedNames.set(slug, latestDate([sharedNames.get(slug), sharedName ?? undefined]));
  }
  // An archived edition keeps its name, so a rename in a later season does not change its pages.
  const editionNameDate = (slug: string, year: number, recordState: string) =>
    recordState === "archived"
      ? (publications.get(editionKey(slug, year))?.sharedName ?? undefined)
      : sharedNames.get(slug);

  const add = (path: string, lastModified?: string) => {
    const url = SITE_ORIGIN + path;
    entries.set(url, { url, ...(lastModified && { lastModified }) });
  };

  const homeDates: (string | undefined)[] = [];
  const appearanceDates = new Map<string, string | undefined>();
  const countries = new Map<string, string | undefined>();
  const months = new Map<number, string | undefined>();
  for (const festival of festivals) {
    const { slug, editionYear, countryCode, lineup, headliners } = festival;
    const key = editionYear === undefined ? undefined : editionKey(slug, editionYear);
    const publication = key === undefined ? undefined : publications.get(key);
    const nameDate = sharedNames.get(slug);
    const approvedAt = festival.editionLifecycle?.approvedAt;
    const lifecycleApproval =
      approvedAt && Date.parse(approvedAt) <= now.getTime() ? approvedAt : undefined;
    const venueDate = festival.venue ? (publication?.venue ?? undefined) : undefined;
    const lastModified = latestDate([
      publication?.festival ?? undefined,
      editionOnHiatus(festival) ? undefined : venueDate,
      nameDate,
      key === undefined ? undefined : tierApprovals.get(key),
      lifecycleApproval,
    ]);
    const directoryDate = latestDate([publication?.directory ?? undefined, nameDate]);
    const appearanceDate = latestDate([publication?.appearance ?? undefined, nameDate]);
    // The homepage map still renders persisted venue markers for paused editions.
    homeDates.push(lastModified, venueDate);
    add(`/festivals/${slug}/`, lastModified);
    for (const name of [...headliners, ...lineup]) {
      appearanceDates.set(name, latestDate([appearanceDates.get(name), appearanceDate]));
    }
    if (/^[A-Z]{2}$/.test(countryCode)) {
      countries.set(
        countryCode,
        latestDate([countries.get(countryCode), directoryDate, lifecycleApproval]),
      );
    }
    for (let month = 1; month <= 12; month += 1) {
      if (festivalOverlapsMonth(festival, month))
        months.set(month, latestDate([months.get(month), directoryDate]));
    }
  }

  add("/", latestDate(homeDates));
  for (const { name, slug } of [...artists, ...pastArtists]) {
    const pastDates = (pastAppearances[slug] ?? []).flatMap((edition) => [
      publications.get(editionKey(edition.slug, edition.editionYear))?.appearance ?? undefined,
      sharedNames.get(edition.slug),
    ]);
    add(`/artists/${slug}/`, latestDate([appearanceDates.get(name), ...pastDates]));
  }
  // No publication records when a name joined the artist directory, so it has no date.
  if (artists.length + pastArtists.length) add("/artists/");
  if (countries.size) add("/countries/", latestDate([...countries.values()]));
  if (months.size) add("/months/", latestDate([...months.values()]));
  for (const [code, date] of countries) add(`/countries/${code.toLowerCase()}/`, date);
  for (const [month, date] of months) add(`/months/${String(month).padStart(2, "0")}/`, date);

  const years = new Map<number, string | undefined>();
  const archiveDates: (string | undefined)[] = [];
  const publicEditions = publicSeasonEditions(editions);
  for (const { slug, editionYear, recordState, snapshotAt } of publicEditions) {
    const publication = publications.get(editionKey(slug, editionYear));
    const nameDate = editionNameDate(slug, editionYear, recordState);
    const validSnapshot =
      snapshotAt && Date.parse(snapshotAt) <= now.getTime() ? snapshotAt : undefined;
    add(
      `/festivals/${slug}/${editionYear}/`,
      latestDate([publication?.edition ?? undefined, nameDate, validSnapshot]),
    );
  }
  for (const { slug, editionYear, recordState } of publicEditions) {
    const publication = publications.get(editionKey(slug, editionYear));
    const nameDate = editionNameDate(slug, editionYear, recordState);
    const listingDate = latestDate([publication?.listing ?? undefined, nameDate]);
    years.set(editionYear, latestDate([years.get(editionYear), listingDate]));
    if (recordState === "archived" || recordState === "tracking") archiveDates.push(listingDate);
  }
  for (const [year, date] of years) add(`/editions/${year}/`, date);
  add("/browse/");
  if (hasArchiveRecords(publicEditions)) add("/archive/", latestDate(archiveDates));
  add("/submit/");
  for (const topic of guideTopics) add(`/guides/${topic}/`);
  for (const page of ["announcements", "about", "faq"]) add(`/${page}/`);
  return [...entries.values()];
}

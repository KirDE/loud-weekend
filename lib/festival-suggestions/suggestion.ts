import { z } from "zod";
import { latinSlug } from "../catalog/artist-slug.ts";
import { officialSiteHost } from "../official-site.ts";
import { officialEvidenceUrl } from "../submission-follow-on-edition.ts";
import { newFestivalEvidence } from "../submission-new-festival.ts";

export const festivalSuggested = "FESTIVAL_SUGGESTED";

/** What the search found about a festival that the catalogue does not have. A person reviews it. */
export const festivalSuggestion = z.strictObject({
  /** The same fields as in the onboarding request, so they can be copied into it. */
  festival: newFestivalEvidence
    .pick({ slug: true, name: true, aliases: true, countryCode: true, officialUrl: true })
    .partial({ countryCode: true }),
  /** Several countries contradict each other. Then `festival` has none, and the reviewer adds the right one. */
  countryCodes: z.array(newFestivalEvidence.shape.countryCode).min(1),
  editionYear: z.int().min(2000).max(2099),
  /** What the official site says about this edition. */
  edition: z.strictObject({
    url: officialEvidenceUrl,
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    excerpt: newFestivalEvidence.shape.excerpt.optional(),
  }),
  /** The reason for the suggestion. */
  genres: z.array(z.string()).min(1),
  /** For the review only: the catalogue has no attendance figures. Null: size unknown. */
  size: z.strictObject({ visitors: z.int().positive(), year: z.int().optional() }).nullable(),
  /** The entry of the open data that names the genres and the size. */
  sourceUrl: z.url({ protocol: /^https$/ }),
});
export type FestivalSuggestion = z.infer<typeof festivalSuggestion>;

export function readFestivalSuggestion(audit: { action: string; detail: unknown }[]) {
  const entry = audit.find(({ action }) => action === festivalSuggested);
  return festivalSuggestion.strip().safeParse(entry?.detail).data ?? null;
}

/** The proposed address of a festival page. The reviewer can change it. */
export function suggestedSlug(name: string, officialUrl: string) {
  const slug = latinSlug(name);
  // One letter can become two, so the slug of a valid name can be too long.
  return /[a-z]/.test(slug) && newFestivalEvidence.shape.slug.safeParse(slug).success
    ? slug
    : latinSlug(officialSiteHost(officialUrl)?.split(".")[0] ?? "");
}

import type { Metadata } from "next";
import type { FestivalEdition } from "./domain/edition";
import { editionDateInterval, formatFestivalDateRange } from "./festival-dates.ts";
import type { Language } from "./language-preference.ts";
import { absolutePublicUrl } from "./public-url.ts";

const copy = {
  en: {
    festivals: "Festival",
    artists: "Artist",
    unknown: "Dates not confirmed",
    hiatus: "Edition on hiatus",
  },
  de: {
    festivals: "Festival",
    artists: "Künstler",
    unknown: "Termine nicht bestätigt",
    hiatus: "Festivalausgabe pausiert",
  },
  ru: {
    festivals: "Фестиваль",
    artists: "Артист",
    unknown: "Даты не подтверждены",
    hiatus: "Фестиваль на паузе",
  },
} satisfies Record<Language, Record<string, string>>;

export type PreviewKind = "festivals" | "artists";
type RecordState = FestivalEdition["recordState"];
type PreviewEntity =
  | { kind: "festivals"; slug: string; year: number; recordState?: RecordState }
  | { kind: "artists"; slug: string };
type PreviewTarget = PreviewEntity & { name: string };

export const previewSize = { width: 1200, height: 630 };

/** A tracked next edition has a public page, but readSocialPreview has no image of it. */
export function hasPreviewImage(recordState?: RecordState) {
  return recordState !== "tracking";
}

export function socialPreviewImageUrl(target: PreviewEntity, language: Language = "en") {
  const { kind, slug } = target;
  const yearPath = kind === "festivals" ? `/${target.year}` : "";
  return absolutePublicUrl(
    `/api/social/${language}/${kind}/${encodeURIComponent(slug)}${yearPath}`,
  );
}

export function socialPreviewMetadata(
  target: PreviewTarget,
  canonical: string,
  language: Language = "en",
): Pick<Metadata, "openGraph" | "twitter"> {
  const { kind, name } = target;
  // Next.js adds the title and description of the page.
  const openGraph = { type: "website", url: absolutePublicUrl(canonical) } as const;
  if (kind === "festivals" && !hasPreviewImage(target.recordState)) return { openGraph };
  const image = {
    url: socialPreviewImageUrl(target, language),
    alt: `${copy[language][kind]}: ${name}${kind === "festivals" ? ` · ${target.year}` : ""}`,
    type: "image/png",
    ...previewSize,
  };
  return {
    openGraph: { ...openGraph, images: [image] },
    twitter: { card: "summary_large_image", images: [image] },
  };
}

export type PreviewCard = {
  kind: PreviewKind;
  language: Language;
  name: string;
  detail?: string;
  headliners?: readonly string[];
};

export function previewLabel(card: PreviewCard) {
  return copy[card.language][card.kind];
}

export function festivalPreviewDate(
  year: number,
  language: Language,
  dates: { startDate?: string; endDate?: string } | null,
) {
  const edition = { ...dates, editionYear: year };
  const formatted = editionDateInterval(edition) && formatFestivalDateRange(edition, language, "");
  return formatted || `${year} · ${copy[language].unknown}`;
}

export function festivalPreviewHiatus(year: number, language: Language) {
  return `${year} · ${copy[language].hiatus}`;
}

/** Keep stored billing intact in metadata; bound only its visual representation. */
export function previewText(value: string, limit: number) {
  const text = value.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
  const segments = new Intl.Segmenter().segment(text);
  let count = 0;
  for (const { index } of segments) {
    if (count++ === limit) return text.slice(0, index).trimEnd() + "…";
  }
  return text;
}

import type { CheerioAPI } from "cheerio";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "./admission-evidence.ts";
import type { ArchiveWatchProof } from "./archive-watch.ts";
import { nestsWithinLimit } from "./page-branches.ts";
import { MAX_DOCUMENT_URL_LENGTH, type RecipeStep } from "./schema.ts";

type Rule = Extract<NonNullable<RecipeStep["archiveWatch"]>, { kind: "mediaCohort" }>;
type ReviewReason = Extract<ArchiveWatchProof, { outcome: "review" }>["reason"];
const review = (reason: ReviewReason): ArchiveWatchProof => ({ outcome: "review", reason });
const MAX_MEDIA_LINKS = 32;
const MAX_NEWS_HEADINGS = 24;
const semanticHeading = 'h1,h2,h3,h4,h5,h6,[role~="heading" i]';
const plain = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");

/** Structural DOM IDs can resemble years without identifying an edition. */
export function mediaArchiveScanText(source: string) {
  return source
    .replace(/<[a-z](?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, (tag) =>
      tag.replace(
        /(?<!\s)\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?/g,
        (attribute, name) => (/^(?:id|class)$/i.test(name) ? "" : attribute),
      ),
    )
    .replace(/&#(?:x([\da-f]{1,6})|(\d{1,7}));/gi, (_match, hex, decimal) => {
      const codePoint = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : " ";
    });
}

export function containsNewMediaYear(
  text: string,
  prefix: Rule["filenamePrefix"],
  expectedYear: number,
) {
  for (const [, year] of text.matchAll(new RegExp(prefix + "(\\d{2})", "gi"))) {
    if (2000 + Number(year) >= expectedYear) return true;
  }
  return false;
}

function mediaPath(href: string, origin: string, rule: Rule) {
  if (!href || href.length > MAX_DOCUMENT_URL_LENGTH) return;
  const path = href.startsWith(origin + "/") ? href.slice(origin.length) : href;
  if (!path.startsWith(rule.mediaPathPrefix)) return;
  const [year, month, filename, ...extra] = path.slice(rule.mediaPathPrefix.length).split("/");
  const suffix = "." + rule.extension;
  if (
    extra.length ||
    !/^20\d{2}$/.test(year) ||
    !/^(?:0[1-9]|1[0-2])$/.test(month) ||
    !filename?.toLowerCase().endsWith(suffix)
  )
    return;
  return {
    uploadYear: Number(year),
    stem: filename.slice(0, -suffix.length).toLowerCase(),
  };
}

function cohortYear(
  html: CheerioAPI,
  cohort: ReturnType<CheerioAPI>,
  rule: Rule,
  origin: string,
  expectedYear: number,
) {
  const links = cohort.find(rule.mediaLink).toArray();
  if (
    links.length < 3 ||
    links.length > MAX_MEDIA_LINKS ||
    links.length !== cohort.find("a[href]").length ||
    !nestsWithinLimit(html(links))
  )
    return;
  const stems = new Set<string>();
  const prefix = rule.filenamePrefix.toLowerCase();
  let year: number | undefined;
  let posters = 0;
  for (const [index, node] of links.entries()) {
    const link = html(node);
    if (!link.is("a[href]") || !admissionVisible(html, link.add(link.find("*")))) return;
    const media = mediaPath(link.attr("href") ?? "", origin, rule);
    if (!media || stems.has(media.stem) || media.uploadYear >= expectedYear) return;
    stems.add(media.stem);
    const poster =
      media.stem.startsWith(prefix) &&
      /^(\d{2})-[a-z0-9_-]+$/.exec(media.stem.slice(prefix.length));
    if (poster) {
      const edition = 2000 + Number(poster[1]);
      if (
        edition < media.uploadYear ||
        edition >= expectedYear ||
        (year !== undefined && year !== edition)
      )
        return;
      year = edition;
      posters += 1;
      continue;
    }
    const brand = rule.terminalBrand;
    const brandPrefix = brand?.filenamePrefix.toLowerCase();
    if (
      index !== links.length - 1 ||
      !brand ||
      !brandPrefix ||
      !media.stem.startsWith(brandPrefix) ||
      !/^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(media.stem.slice(brandPrefix.length)) ||
      plain(renderedTicketText(link)) !== plain(brand.label)
    )
      return;
  }
  if (posters >= 3) return year;
}

export function readMediaArchive(
  html: CheerioAPI,
  route: { url: string; exactCanonical: boolean },
  rootSelector: string,
  headingSelector: string,
  rule: Rule,
  expectedYear: number,
): ArchiveWatchProof {
  if (!route.exactCanonical || html("base[href]").length) return review("mediaCohortUnproven");
  const root = html(rootSelector);
  if (root.length !== 1) return review("mediaCohortUnproven");
  const media = root.find(rule.mediaScope);
  if (media.length !== 1 || !admissionVisible(html, media)) return review("mediaCohortUnproven");
  const year = cohortYear(html, media, rule, new URL(route.url).origin, expectedYear);
  if (!year) return review("mediaCohortUnproven");
  const news = root.find(rule.newsScope);
  if (news.length !== 1) return review("newsEditionUnproven");
  const headings = news.find(headingSelector);
  const firstVisible = news
    .find(semanticHeading)
    .filter((_, node) => admissionVisible(html, html(node)))
    .first();
  if (
    news.is(media) ||
    media.find(news).length ||
    news.find(media).length ||
    headings.length < 2 ||
    headings.length > MAX_NEWS_HEADINGS ||
    !nestsWithinLimit(headings) ||
    headings[0] !== firstVisible[0] ||
    headings.toArray().some((node) => {
      const heading = html(node);
      return (
        !heading.is(semanticHeading) || !admissionVisible(html, heading.add(heading.find("*")))
      );
    })
  )
    return review("newsEditionUnproven");
  const matches = [...renderedTicketText(headings.first()).matchAll(/\b(20\d{2})\b/g)];
  if (matches.length !== 1) return review("newsEditionUnproven");
  if (Number(matches[0][1]) !== year) return review("editionYearsDisagree");
  return { outcome: "archive", observedYear: year, recoveredEventBrace: false };
}

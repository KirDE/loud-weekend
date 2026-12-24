import type { CheerioAPI } from "cheerio";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible } from "./admission-evidence.ts";
import type { ArchiveWatchProof } from "./archive-watch.ts";
import { MAX_DOCUMENT_URL_LENGTH, type RecipeStep } from "./schema.ts";

type Rule = Extract<NonNullable<RecipeStep["archiveWatch"]>, { kind: "reviewedRecap" }>;
type Selection = ReturnType<CheerioAPI>;
const semanticHeading = 'h1,h2,h3,h4,h5,h6,[role~="heading" i]';
const staticArtworkTags = "div,section,figure,span,img";
const paddingDeclaration = /^padding(?:-(?:top|right|bottom|left))?\s*:\s*(?:0|\d{1,3}px)$/i;
const normalize = (value: string) => value.normalize("NFC").trim().replace(/\s+/gu, " ");
const review = (
  reason: Extract<ArchiveWatchProof, { outcome: "review" }>["reason"],
): ArchiveWatchProof => ({
  outcome: "review",
  reason,
});

function visibleText(html: CheerioAPI, selected: Selection) {
  if (selected.length !== 1 || !admissionVisible(html, selected.add(selected.find("*")))) return;
  return normalize(renderedTicketText(selected));
}

function repeatsBanner(text: string | undefined, expected: string) {
  const parts = (value: string) => value.split("•").map(normalize).filter(Boolean);
  const expectedParts = parts(expected);
  const actual = parts(text ?? "");
  return (
    expectedParts.length > 0 &&
    actual.length >= expectedParts.length &&
    actual.length <= 256 &&
    actual.length % expectedParts.length === 0 &&
    actual.every((value, i) => value === expectedParts[i % expectedParts.length])
  );
}

function sameOriginUrl(href: string | undefined, origin: string) {
  if (!href || href.length > MAX_DOCUMENT_URL_LENGTH) return;
  try {
    const url = new URL(href, origin);
    if (url.origin === origin) return url;
  } catch {
    return;
  }
}

function directPath(href: string | undefined, origin: string) {
  const url = sameOriginUrl(href, origin);
  if (url && (href === url.pathname || href === origin + url.pathname)) return url.pathname;
}

function exactArtwork(html: CheerioAPI, root: Selection, rule: Rule, origin: string) {
  const media = root.find(rule.artworkScope);
  if (media.length !== 1) return false;
  const slide = media.find(rule.slideSelector);
  const mediaElements = media.add(media.find("*"));
  const unusualStyle = mediaElements
    .filter("[style]")
    .toArray()
    .some((node) =>
      (html(node).attr("style") ?? "")
        .split(";")
        .map((declaration) => declaration.trim())
        .filter(Boolean)
        .some((declaration) => !paddingDeclaration.test(declaration)),
    );
  if (
    slide.length !== 1 ||
    !admissionVisible(html, slide) ||
    mediaElements.not(staticArtworkTags).length ||
    mediaElements.filter("img[srcset],img[data-src],img[data-srcset]").length ||
    normalize(renderedTicketText(media)) ||
    unusualStyle
  )
    return false;
  const images = media.find("img");
  if (
    images.length !== rule.artworkPaths.length ||
    images.length !== slide.find("img").length ||
    !admissionVisible(html, images)
  )
    return false;
  const paths = new Set(images.toArray().map((node) => directPath(html(node).attr("src"), origin)));
  return (
    paths.size === rule.artworkPaths.length && rule.artworkPaths.every((path) => paths.has(path))
  );
}

function publishedDate(label: string | undefined) {
  const parts = /^(\d{2})·(\d{2})·(20\d{2})$/.exec(label ?? "");
  if (!parts) return;
  const [, day, month, year] = parts;
  const date = `${year}-${month}-${day}`;
  if (isCalendarDate(date)) return date;
}

function recapNewsYear(html: CheerioAPI, root: Selection, rule: Rule, origin: string) {
  const news = root.find(rule.newsScope);
  if (news.length !== 1) return;
  const cards = news.find("a[href]").toArray();
  const newsPrefixes = rule.newsCards.map(({ path }) => path.slice(0, path.lastIndexOf("/") + 1));
  const newsLinks = root.find("a[href]").filter((_, node) => {
    const url = sameOriginUrl(html(node).attr("href"), origin);
    return url !== undefined && newsPrefixes.some((prefix) => url.pathname.startsWith(prefix));
  });
  if (
    !admissionVisible(html, news) ||
    cards.length !== rule.newsCards.length ||
    newsLinks.length !== cards.length ||
    news.find(semanticHeading).length !== cards.length
  )
    return;
  const dates: string[] = [];
  const statements: string[] = [];
  for (const [index, node] of cards.entries()) {
    const card = html(node);
    const path = directPath(card.attr("href"), origin);
    const heading = card.find(rule.newsHeading);
    const title = visibleText(html, heading);
    const dateLabel = visibleText(html, card.find(rule.newsDate));
    const date = publishedDate(dateLabel);
    const expected = rule.newsCards[index];
    const accessibleTitle = card.attr("aria-label");
    if (
      path !== expected.path ||
      title !== expected.title ||
      date !== expected.date ||
      (accessibleTitle !== undefined && normalize(accessibleTitle) !== title) ||
      normalize(renderedTicketText(card)) !== `${title} ${dateLabel}` ||
      !heading.is(semanticHeading)
    )
      return;
    dates.push(date);
    statements.push(`${title} ${dateLabel}`);
  }
  const year = dates[0].slice(0, 4);
  if (
    normalize(renderedTicketText(news)) === statements.join(" ") &&
    dates.every((date, index) => date.startsWith(year) && (index === 0 || date <= dates[index - 1]))
  )
    return Number(year);
}

export function readReviewedRecap(
  html: CheerioAPI,
  route: { url: string; exactCanonical: boolean },
  rootSelector: string,
  bannerSelector: string,
  rule: Rule,
  expectedYear: number,
): ArchiveWatchProof {
  if (
    html("base[href]").length ||
    (!route.exactCanonical && html('link[rel~="canonical" i]').length)
  )
    return review("heroUnproven");
  const root = html(rootSelector);
  if (root.length !== 1 || !admissionVisible(html, root)) return review("heroUnproven");
  const origin = new URL(route.url).origin;
  const banner = root.find(bannerSelector);
  const badge = root.find(rule.badgeSelector);
  const marker = badge.attr("title") ?? "";
  const yearText = marker.startsWith(rule.badgePrefix) ? marker.slice(rule.badgePrefix.length) : "";
  if (
    badge.length !== 1 ||
    !admissionVisible(html, badge) ||
    !/^20\d{2}$/.test(yearText) ||
    !banner.is(semanticHeading) ||
    !repeatsBanner(visibleText(html, banner), rule.bannerText)
  )
    return review("heroUnproven");
  if (!exactArtwork(html, root, rule, origin)) return review("mediaCohortUnproven");
  const year = recapNewsYear(html, root, rule, origin);
  if (!year) return review("newsEditionUnproven");
  const badges = [...html.html().matchAll(new RegExp(rule.badgePrefix + "(20\\d{2})(?!\\d)", "g"))];
  if (
    Number(yearText) !== year ||
    year >= expectedYear ||
    badges.some(([, value]) => Number(value) !== year)
  )
    return review("editionYearsDisagree");
  return { outcome: "archive", observedYear: year, recoveredEventBrace: false };
}

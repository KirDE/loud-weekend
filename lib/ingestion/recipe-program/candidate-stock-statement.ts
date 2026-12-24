import type { CheerioAPI } from "cheerio";
import { z } from "zod";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { admissionVisible, htmlChildren } from "../recipes/admission-evidence.ts";
import { sha256Text } from "../recipes/capture.ts";
import { loadPage } from "../recipes/page-branches.ts";
import {
  hasCurrentEditionMarkers,
  MAX_SCOPED_EVIDENCE_ELEMENTS,
} from "./candidate-edition-witness.ts";
import { programEvidenceLocator } from "./evidence.ts";
import type { RecipeProgramDocument } from "./protocol.ts";
import { hasStableStockStyleContext } from "./stock-statement-css.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}<>]+$/u);
const staticImageUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.href === value &&
      /\.(?:png|jpe?g|webp|gif|avif)$/i.test(url.pathname)
    );
  });

export const stockStatementAuthority = z.strictObject({
  article: programEvidenceLocator,
  editorialBoundary: z.strictObject({
    selector: programEvidenceLocator,
    precedingNavigation: z
      .strictObject({ locator: programEvidenceLocator, markupSha256: z.hash("sha256") })
      .optional(),
  }),
  stylesheetSha256: z.hash("sha256"),
  articleStructureSha256: z.hash("sha256"),
  heading: z.strictObject({ selector: programEvidenceLocator, text: label }),
  statement: z.strictObject({ selector: programEvidenceLocator, text: label }),
  publishedAt: z.iso.datetime({ offset: true }),
  articleDateLabel: z.iso.datetime({ offset: true }).optional(),
  articleTextSha256: z.hash("sha256"),
  decorativeImages: z
    .array(
      z.strictObject({
        href: staticImageUrl,
        src: staticImageUrl,
        srcset: z
          .array(z.strictObject({ url: staticImageUrl, width: z.int().positive().max(10000) }))
          .max(8),
      }),
    )
    .max(4)
    .optional(),
});

type StockStatementAuthority = z.infer<typeof stockStatementAuthority>;
type Selection = ReturnType<CheerioAPI>;
const articleMarkup =
  "div,article,section,h1,h2,h3,h4,h5,h6,p,span,br,ol,ul,li,blockquote,abbr,b,i,strong,em,small,a,img";
const outsideArticle =
  "nav,header,footer,aside,form,[role~=navigation i],[role~=contentinfo i]," +
  "[role~=banner i],[role~=complementary i],dialog:not([open]),details:not([open])";
const headings = "h1,h2,h3,h4,h5,h6";
const MAX_ARTICLE_TEXT = 6000;
const MAX_STYLESHEETS = 64;
const MAX_STYLESHEET_BYTES = 128 * 1024;
const MAX_ARTICLE_STRUCTURE_BYTES = 64 * 1024;
const MAX_ARTICLE_ANCESTORS = 24;
const MAX_EDITORIAL_SIBLINGS = 8;
const text = (element: Selection) => renderedTicketText(element).normalize("NFC");
const editorialText = (value: string) => value.replace(/\s+/gu, " ").trim().toLowerCase();

export function stockStatementTextSha256(article: Selection) {
  const prose = editorialText(text(article));
  if (prose && prose.length <= MAX_ARTICLE_TEXT) return sha256Text(prose);
}

/** Pin the ordered stylesheet controls present in the reviewed HTML, including inline CSS. */
export function stockStatementStylesSha256(html: CheerioAPI) {
  const sheets = html('style,link[rel~="stylesheet" i],link[as="style" i]');
  if (sheets.length > MAX_STYLESHEETS) return;
  const serialized = JSON.stringify(sheets.toArray().map((node) => html.html(node)));
  if (Buffer.byteLength(serialized, "utf8") <= MAX_STYLESHEET_BYTES) return sha256Text(serialized);
}

/** Capture selector inputs along the admitted article, without hashing unrelated DOM or raw text. */
export function stockStatementStructureSha256(article: Selection) {
  if (article.length !== 1) return;
  const ancestors = article.parents().toArray().reverse();
  const descendants = article.find("*").toArray();
  if (ancestors.length > MAX_ARTICLE_ANCESTORS || descendants.length > MAX_SCOPED_EVIDENCE_ELEMENTS)
    return;

  const nodes = [...ancestors, article[0], ...descendants];
  const positions = new Map(nodes.map((node, position) => [node, position]));
  const structure = [];
  for (const node of nodes) {
    if (!("attribs" in node) || !("name" in node)) return;
    const attributes = Object.keys(node.attribs)
      .sort()
      .map((key) => [key, node.attribs[key]]);
    structure.push([
      node.name,
      node.parent ? (positions.get(node.parent) ?? null) : null,
      attributes,
    ]);
  }
  const serialized = JSON.stringify(structure);
  if (Buffer.byteLength(serialized, "utf8") <= MAX_ARTICLE_STRUCTURE_BYTES)
    return sha256Text(serialized);
}

function editorialChildren(boundary: Selection) {
  return boundary
    .contents()
    .toArray()
    .filter((node) => (node.type === "text" ? Boolean(node.data.trim()) : node.type !== "comment"));
}

function hasClosedEditorialBoundary(
  html: CheerioAPI,
  boundary: Selection,
  article: Selection,
  authority: StockStatementAuthority,
) {
  const { precedingNavigation } = authority.editorialBoundary;
  const content = editorialChildren(boundary);
  if (!precedingNavigation) return content.length === 1 && content[0] === article[0];
  const navigation = htmlChildren(boundary, precedingNavigation.locator);
  return (
    content.length === 2 &&
    navigation.length === 1 &&
    content[0] === navigation[0] &&
    content[1] === article[0] &&
    sha256Text(html.html(navigation[0])) === precedingNavigation.markupSha256
  );
}

function changedEditorialSha256(
  html: CheerioAPI,
  boundary: Selection,
  article: Selection,
  authority: StockStatementAuthority,
  articleSha256: string | undefined,
) {
  const children = editorialChildren(boundary);
  if (!articleSha256 || children.length > MAX_EDITORIAL_SIBLINGS) return;
  const navigation = authority.editorialBoundary.precedingNavigation;
  const prose = children.flatMap((node) => {
    if (node.type === "text") return [editorialText(node.data.normalize("NFC"))];
    const notice = html(node);
    if (
      node === article[0] ||
      (navigation &&
        notice.is(navigation.locator) &&
        sha256Text(html.html(node)) === navigation.markupSha256) ||
      !notice.is("article,section,p,h1,h2,h3,h4,h5,h6,div") ||
      notice.is(outsideArticle) ||
      notice.find(outsideArticle + ",script,style,template,noscript").length ||
      notice.find("*").length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
      !admissionVisible(html, notice.add(notice.find("*")))
    )
      return [];
    const value = editorialText(text(notice));
    return value ? [value] : [];
  });
  if (
    (prose.length || articleSha256 !== authority.articleTextSha256) &&
    prose.join("\n").length <= MAX_ARTICLE_TEXT
  )
    return sha256Text(JSON.stringify({ articleSha256, prose }));
}

function exactHeadAttribute(html: CheerioAPI, selector: string, field: string, expected: string) {
  const matches = html(selector);
  return matches.length === 1 && matches.parent().is("head") && matches.attr(field) === expected;
}

function namesExactEdition(value: string, year: number) {
  const years = value.match(/\b20\d{2}\b/gu) ?? [];
  return years.length > 0 && years.every((candidate) => Number(candidate) === year);
}

function approvedDecorations(
  html: CheerioAPI,
  article: Selection,
  authority: StockStatementAuthority,
  origin: string,
) {
  const pinned = authority.decorativeImages ?? [];
  const links = article.find("a").toArray();
  const images = article.find("img").toArray();
  if (links.length !== pinned.length || images.length !== pinned.length) return false;
  return pinned.every(({ href, src, srcset }, index) => {
    const anchor = html(links[index]);
    const image = html(images[index]);
    const expectedSrcset = srcset.map(({ url, width }) => `${url} ${width}w`).join(", ");
    return (
      [href, src, ...srcset.map(({ url }) => url)].every((url) => new URL(url).origin === origin) &&
      text(anchor) === "" &&
      anchor.children().length === 1 &&
      anchor.children()[0] === images[index] &&
      anchor.attr("href") === href &&
      image.attr("src") === src &&
      (image.attr("alt") ?? "") === "" &&
      (image.attr("srcset") ?? "")
        .split(",")
        .map((part) => part.trim())
        .join(", ") === expectedSrcset
    );
  });
}

function hasClosedArticleMarkup(
  html: CheerioAPI,
  article: Selection,
  authority: StockStatementAuthority,
) {
  const descendants = article.find("*");
  if (
    descendants.length > MAX_SCOPED_EVIDENCE_ELEMENTS ||
    !admissionVisible(html, descendants.add(article))
  )
    return false;
  const dateLabels = descendants.add(article).filter("[title]");
  if (
    authority.articleDateLabel
      ? dateLabels.length !== 1 ||
        !dateLabels.is("abbr") ||
        dateLabels.attr("title") !== authority.articleDateLabel
      : dateLabels.length > 0
  )
    return false;
  return descendants
    .add(article)
    .toArray()
    .every((node) => {
      const element = html(node);
      if (!element.is(articleMarkup) || !("attribs" in node)) return false;
      return Object.keys(node.attribs).every((key) => {
        if (key === "class" || key === "id" || key.startsWith("data-")) return true;
        if (key === "title") return element.is("abbr");
        if (element.is("a")) return key === "href";
        if (element.is("img"))
          return [
            "src",
            "srcset",
            "sizes",
            "alt",
            "width",
            "height",
            "decoding",
            "fetchpriority",
            "loading",
          ].includes(key);
        return false;
      });
    });
}

/** Prove reviewed whole-event wording within the complete visible official article. */
export function readStockStatement(
  document: RecipeProgramDocument,
  authority: StockStatementAuthority,
  year: number,
) {
  const html = loadPage(document.body);
  const article = html(authority.article);
  const boundary = html(authority.editorialBoundary.selector);
  const publishedAt = Date.parse(authority.publishedAt);
  if (
    html("base[href]").length ||
    !exactHeadAttribute(html, 'link[rel~="canonical" i]', "href", document.url) ||
    !exactHeadAttribute(html, 'meta[property="og:url" i]', "content", document.url) ||
    !exactHeadAttribute(
      html,
      'meta[property="article:published_time" i]',
      "content",
      authority.publishedAt,
    ) ||
    !Number.isFinite(publishedAt) ||
    publishedAt > Date.parse(document.observedAt) ||
    article.length !== 1 ||
    !article.is("article,div,section") ||
    !article.closest("body").length ||
    boundary.length !== 1 ||
    !boundary.is("main,article,div,section") ||
    article.parent()[0] !== boundary[0] ||
    article.closest(outsideArticle).length ||
    !admissionVisible(html, article) ||
    article.parents().is("[style]") ||
    stockStatementStylesSha256(html) !== authority.stylesheetSha256 ||
    !hasClosedArticleMarkup(html, article, authority) ||
    !hasStableStockStyleContext(html, article) ||
    !hasCurrentEditionMarkers(
      html,
      article.add(article.parentsUntil("body")).add(article.find("*")),
      year,
    )
  )
    return { status: "unverified" as const };
  const heading = htmlChildren(article, authority.heading.selector);
  const statement = htmlChildren(article, authority.statement.selector).filter(
    (_, node) => text(html(node)) === authority.statement.text,
  );
  const articleSha256 = stockStatementTextSha256(article);
  if (
    stockStatementStructureSha256(article) !== authority.articleStructureSha256 ||
    !hasClosedEditorialBoundary(html, boundary, article, authority) ||
    heading.length !== 1 ||
    !heading.is(headings) ||
    text(heading) !== authority.heading.text ||
    statement.length !== 1 ||
    !namesExactEdition(authority.heading.text, year) ||
    !namesExactEdition(authority.statement.text, year) ||
    !approvedDecorations(html, article, authority, new URL(document.url).origin) ||
    articleSha256 !== authority.articleTextSha256
  )
    return {
      status: "unverified" as const,
      changedEditorialSha256: changedEditorialSha256(
        html,
        boundary,
        article,
        authority,
        articleSha256,
      ),
    };
  return {
    status: "verified" as const,
    excerpt: [authority.heading.text, authority.publishedAt, authority.statement.text].join("; "),
  };
}

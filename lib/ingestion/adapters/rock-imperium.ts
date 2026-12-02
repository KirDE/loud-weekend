import { load } from "cheerio";
import type { TicketOfferProposalBatch } from "../../domain/ticket-offer-proposal.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FestivalCandidate, FestivalSource, FieldEvidence } from "../types.ts";
import { INGESTION_SCHEMA_VERSION } from "../types.ts";

const festivalSlug = "rock-imperium";
const festivalHost = "www.rockimperiumfestival.es";
const officialOrigin = `https://${festivalHost}`;
const strategy = "html_fallback";
const homepagePath = /^\/(?:es\/|en\/)?$/;
const sellerHost = "www.madnesslive.es";
export const envelopeKind = "rock-imperium-linked-pass-v1";
export type PassDocument = { url: string; html: string };
export type PassEnvelope = { kind: typeof envelopeKind; home: string; documents: PassDocument[] };

export function createRockImperiumPreviewSource(editionYear: number): FestivalSource {
  return {
    festivalSlug,
    url: `${officialOrigin}/`,
    strategies: [strategy],
    editionYear,
    enabled: true,
    refreshPolicy: "daily",
  };
}

export function isRockImperiumSource(source: FestivalSource): boolean {
  try {
    const url = new URL(source.url);
    return (
      source.festivalSlug === festivalSlug &&
      source.strategies.includes(strategy) &&
      url.protocol === "https:" &&
      url.hostname === festivalHost &&
      !url.port &&
      !url.username &&
      !url.password &&
      homepagePath.test(url.pathname) &&
      !source.fetchUrl &&
      !source.followLinkPattern
    );
  } catch {
    return false;
  }
}

function clean(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
}
function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;|&#38;/gi, "&")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&[a-z]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function title(html: string): string {
  return text(clean(html).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "");
}
function currentTitle(html: string, year: number): boolean {
  const t = title(html);
  return (
    /\bRock Imperium Festival\b/i.test(t) &&
    new RegExp(`\\b${year}\\b`).test(t) &&
    [...t.matchAll(/\b20\d{2}\b/g)].every(([y]) => Number(y) === year)
  );
}
function sellerUrl(href: string, base: string): URL | undefined {
  try {
    const url = new URL(href.replace(/&amp;/gi, "&"), base);
    if (
      url.protocol === "https:" &&
      url.hostname === sellerHost &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return url;
  } catch {
    /* Invalid links are not evidence. */
  }
  return undefined;
}
function actionableMarkup(html: string) {
  const $ = load(html);
  $(
    "script,style,template,noscript,[hidden],[inert],[aria-hidden='true'],[disabled],[aria-disabled='true']",
  ).remove();
  $("[style]").each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(element).attr("style") ?? ""))
      $(element).remove();
  });
  return $;
}
function links(html: string): { href: string; label: string }[] {
  const $ = actionableMarkup(html);
  return $("a[href]")
    .map((_, element) => ({
      href: $(element).attr("href") ?? "",
      label: text($(element).text()),
    }))
    .get();
}
const closingBillTitle = (year: number) =>
  `ROCK IMPERIUM FESTIVAL ${year} CIERRA SU CARTEL Y ANUNCIA LA DISTRIBUCIÓN POR DÍAS`;

export function findRockImperiumLineupArticle(
  html: string,
  source: FestivalSource,
): string | undefined {
  if (!isRockImperiumSource(source) || !currentTitle(html, source.editionYear)) return undefined;
  const $ = actionableMarkup(html);
  return unique(
    $(".dt-blog-shortcode article.category-noticias h2.entry-title > a[href]")
      .toArray()
      .flatMap((element) => {
        if (renderedTicketText($(element)) !== closingBillTitle(source.editionYear)) return [];
        try {
          const url = new URL($(element).attr("href") ?? "", officialOrigin);
          const path = new RegExp(`^/es/[a-z0-9-]+-${source.editionYear}(?:-[a-z0-9]+)*/$`);
          return url.origin === officialOrigin &&
            path.test(url.pathname) &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash
            ? [url.href]
            : [];
        } catch {
          return [];
        }
      }),
  );
}

const spanishHomeUrl = officialOrigin + "/es/";

export function findRockImperiumSpanishHome(
  html: string,
  source: FestivalSource,
): string | undefined {
  if (!isRockImperiumSource(source) || !currentTitle(html, source.editionYear)) return undefined;
  const $ = load(html);
  const links = $('head link[rel="alternate"][hreflang="es"]');
  const canonical = $('head link[rel="canonical"]');
  return links.length === 1 &&
    links.attr("href") === spanishHomeUrl &&
    canonical.length === 1 &&
    canonical.attr("href") === officialOrigin + "/en/"
    ? spanishHomeUrl
    : undefined;
}

export function findRockImperiumCollectedLineupArticle(
  home: string,
  documents: readonly PassDocument[],
  source: FestivalSource,
): string | undefined {
  const direct = findRockImperiumLineupArticle(home, source);
  if (direct) return direct;
  const alternate = findRockImperiumSpanishHome(home, source);
  const matches = documents.filter((item) => item.url === alternate);
  if (matches.length !== 1) return undefined;
  const $ = load(matches[0].html);
  const canonical = $('head link[rel="canonical"]');
  if (canonical.length !== 1 || canonical.attr("href") !== alternate) return undefined;
  return findRockImperiumLineupArticle(matches[0].html, source);
}

const cancellationLanguage = new RegExp(
  "cancelaci[oó]n|retirad[ao]|sustituy[ea]|baja del cartel" +
    "|no (?:actuar[aá]n?|podr[aá]n? (?:actuar|tocar|participar))" +
    "|cancelled|canceled|withdrawn|will not perform|replaces",
  "i",
);

function closingBill(document: PassDocument, year: number) {
  const $ = actionableMarkup(document.html);
  const canonical = $('head link[rel="canonical"]');
  const heading = $("h1");
  const article = $("article.type-post.category-noticias");
  if (
    canonical.length !== 1 ||
    canonical.attr("href") !== document.url ||
    heading.length !== 1 ||
    renderedTicketText(heading) !== closingBillTitle(year) ||
    article.length !== 1 ||
    !/<\/article>/i.test(document.html)
  )
    return;
  const paragraphs = article
    .find(".wpb_text_column p")
    .toArray()
    .map((p) => renderedTicketText($(p)));
  if (cancellationLanguage.test(renderedTicketText(article))) return;
  const intro = `Rock Imperium Festival ${year} presenta su cartel completo y la distribución de bandas por días`;
  if (paragraphs.filter((p) => p.startsWith(intro)).length !== 1) return;
  const prefix = "A los nombres ya anunciados, encabezados por ";
  const separator = ", se incorporan ahora ";
  const credits = paragraphs.filter((p) => p.startsWith(prefix));
  if (credits.length !== 1) return;
  const [credit] = credits;
  // At most 80 names of 70 characters plus separators and the fixed wording.
  if (credit.length > 6_000 || !credit.endsWith(".")) return;
  const parts = credit.slice(prefix.length, -1).split(separator);
  if (parts.length !== 2) return;
  const groups = parts.map((value) => value.split(/, | y /u));
  const names = groups.flat();
  if (
    groups.some((group) => group.length < 2) ||
    names.length > 80 ||
    new Set(names).size !== names.length ||
    names.some((name) => name.length > 70 || !/^[\p{Lu}\d][\p{Lu}\d &'’$!+().-]*$/u.test(name))
  )
    return;
  // This paragraph lists only the named participants, not the poster's entire bill.
  return { names, excerpt: credits[0] };
}

function unique(values: string[]): string | undefined {
  const distinct = [...new Set(values)];
  return distinct.length === 1 ? distinct[0] : undefined;
}
export function hasVerifiedRockImperiumLineup(
  documents: readonly PassDocument[],
  articleUrl: string,
  year: number,
): boolean {
  const articles = documents.filter((item) => item.url === articleUrl);
  return articles.length === 1 && Boolean(closingBill(articles[0], year));
}

export function findRockImperiumLanding(html: string, source: FestivalSource): string | undefined {
  if (!currentTitle(html, source.editionYear)) return undefined;
  const gateways = links(html).flatMap(({ href }) => {
    const url = sellerUrl(href, source.url);
    // The official gateway may bypass the promoter page and link directly to
    // its current ticket category. Both routes retain the same seller/year gate.
    return url &&
      new RegExp(
        `^/(?:es|en)/(?:pagina/)?\\d+-rock-imperium-festival-${source.editionYear}/?$`,
      ).test(url.pathname)
      ? [url.href]
      : [];
  });
  // Translated navigation can expose ES and EN links to the same seller page.
  // Collapse only the language segment, not distinct IDs or landing/category routes.
  if (!unique(gateways.map((url) => new URL(url).pathname.replace(/^\/(?:es|en)\//, "/"))))
    return undefined;
  const language = new URL(source.url).pathname.startsWith("/en/") ? "en" : "es";
  return gateways.find((url) => new URL(url).pathname.startsWith(`/${language}/`)) ?? gateways[0];
}
export function findRockImperiumCategory(document: PassDocument, year: number): string | undefined {
  if (!currentTitle(document.html, year)) return undefined;
  const current = sellerUrl(document.url, document.url);
  if (
    current &&
    new RegExp(`^/(?:es|en)/\\d+-rock-imperium-festival-${year}/?$`).test(current.pathname)
  )
    return current.href;
  return unique(
    links(document.html).flatMap(({ href, label }) => {
      const url = sellerUrl(href, document.url);
      return url &&
        /comprar entradas|buy tickets/i.test(label) &&
        new RegExp(`^/(?:es|en)/\\d+-rock-imperium-festival-${year}/?$`).test(url.pathname)
        ? [url.href]
        : [];
    }),
  );
}
function generalPass(name: string, year: number): boolean {
  return new RegExp(`^Abono Rock Imperium Festival ${year}(?: \\(Cartagena\\))?$`, "i").test(name);
}
export function findRockImperiumProduct(document: PassDocument, year: number): string | undefined {
  const $ = actionableMarkup(document.html);
  return unique(
    $(
      "h1.product-title,h2.product-title,h3.product-title," +
        "h4.product-title,h5.product-title,h6.product-title,a.product-title",
    )
      .toArray()
      .flatMap((element) => {
        const node = $(element);
        return node.is("a[href]")
          ? [{ href: node.attr("href") ?? "", label: text(node.text()) }]
          : links($.html(element));
      })
      .flatMap(({ href, label }) => {
        const url = sellerUrl(href, document.url);
        return url && generalPass(label, year) && isRockImperiumOfferUrl(url.href, year)
          ? [url.href]
          : [];
      }),
  );
}

// The live linked promoter keeps a textual first-wave announcement even when
// the official homepage bill is image-only. Read sentence subjects, not every
// name mentioned in history/tribute prose, and never reuse older festival news.
const announcementMarker =
  /(?:primera|nueva) (?:ronda|tanda) de confirmaciones|(?:first|new) (?:wave|round) of confirmations/i;

function announcedArtists(document: PassDocument, year: number): string[] | undefined {
  if (!currentTitle(document.html, year)) return undefined;
  const html = clean(document.html).replace(/<(nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => text(m[1]));
  const blocks = paragraphs.filter((p) => announcementMarker.test(p));
  const artistParagraphs = paragraphs.filter(
    (p) => !/^(?:Ticket information|Información entradas)\s*:/i.test(p),
  );
  if (blocks.length !== 1 || cancellationLanguage.test(artistParagraphs.join(" ")))
    return undefined;
  const block = blocks[0];
  if ([...block.matchAll(/\b20\d{2}\b/g)].some(([y]) => Number(y) !== year)) return undefined;
  const names: string[] = [];
  for (const sentence of block.split(/\.\s+/)) {
    // Each supported grammar identifies the performing subject explicitly.
    // Appositions and contextual tribute names must never enter the bill.
    const name =
      sentence.match(
        /^Como gran cabeza de este (?:primer|nuevo) anuncio, (.+?) llegar[aá] a Rock Imperium\b/i,
      )?.[1] ??
      sentence.match(/^(.+?) (?:rendir[aá] homenaje|llegar[aá] a Rock Imperium)\b/i)?.[1] ??
      sentence.match(/^([^,]+), [^,]+, ofrecer[aá]n?\b/i)?.[1] ??
      sentence.match(
        /^As the (?:major )?headliner of this (?:first|new) announcement, (.+?) will arrive at Rock Imperium\b/i,
      )?.[1] ??
      sentence.match(/^(.+?) will (?:pay tribute|arrive at Rock Imperium)\b/i)?.[1] ??
      sentence.match(/^([^,]+), (?:worldwide )?standard-bearers of [^,]+$/i)?.[1] ??
      sentence.match(
        /^Completing this (?:first|new) round of confirmations (?:is|are) ([^,]+),/i,
      )?.[1] ??
      sentence.match(
        /^Completa(?:n)? esta (?:primera|nueva) ronda de confirmaciones ([^,]+),/i,
      )?.[1];
    if (name !== undefined) names.push(name.trim());
  }
  if (
    !names.length ||
    names.length > 50 ||
    names.some(
      (name) =>
        name.length > 100 ||
        !/^[\p{Lu}\d][\p{L}\p{N} &'’$!+().-]*$/u.test(name) ||
        new RegExp(
          "^(?:La formación|El festival|The (?:most|band|festival)|Como" +
            "|Completa|Después|As the|Completing|After)\\b",
          "i",
        ).test(name) ||
        /\b20\d{2}\b/.test(name),
    ) ||
    new Set(names.map((name) => name.toLocaleLowerCase())).size !== names.length
  )
    return undefined;
  return names;
}

function linkedGeneralPass(
  landing: PassDocument | undefined,
  documents: PassDocument[],
  year: number,
) {
  const categoryUrl = landing && findRockImperiumCategory(landing, year);
  const categories = documents.filter((d) => d.url === categoryUrl);
  const category = categories.length === 1 ? categories[0] : undefined;
  const productUrl = category && findRockImperiumProduct(category, year);
  const products = documents.filter((d) => d.url === productUrl);
  return products.length === 1 ? products[0] : undefined;
}

export const ROCK_IMPERIUM_OFFER_PARSER = "rock-imperium-linked-price-v1";

export function isRockImperiumOfferTarget(slug: string, url: string | null): boolean {
  return (
    slug === festivalSlug &&
    url !== null &&
    url.startsWith(officialOrigin) &&
    homepagePath.test(url.slice(officialOrigin.length))
  );
}

export function isRockImperiumOfferUrl(url: string, year: number): boolean {
  const parsed = sellerUrl(url, url);
  return (
    parsed?.href === url &&
    new RegExp(
      `^/(?:es|en)/rock-imperium-festival-${year}/[0-9]+-` +
        `(?:comprar-entrada|buy-tickets)-abono-rock-imperium-festival-${year}-cartagena\\.html$`,
    ).test(parsed.pathname)
  );
}

export function extractRockImperiumOffers(
  bundle: PassEnvelope,
  source: FestivalSource,
  observedAt: string,
): TicketOfferProposalBatch {
  if (
    !isRockImperiumOfferTarget(source.festivalSlug, source.url) ||
    !isRockImperiumSource(source) ||
    bundle.kind !== envelopeKind
  )
    throw new Error("Rock Imperium offer source identity mismatch");
  const year = source.editionYear;
  const landingUrl = findRockImperiumLanding(bundle.home, source);
  const landings = bundle.documents.filter((d) => d.url === landingUrl);
  const product = landings.length === 1 && linkedGeneralPass(landings[0], bundle.documents, year);
  if (!product || !isRockImperiumOfferUrl(product.url, year))
    throw new Error("Rock Imperium general-pass product not confirmed");
  const $ = actionableMarkup(product.html);
  $("nav, header, footer, aside").remove();
  const heading = $("h1");
  const label = text(heading.text());
  const price = $(".product-prices .current-price .current-price-value");
  const visible = renderedTicketText(price);
  const match = /^(\d{1,4}),(\d{2}) €$/.exec(visible) ?? /^€ ?(\d{1,4})\.(\d{2})$/.exec(visible);
  const amountMinor = match && Number(match[1]) * 100 + Number(match[2]);
  const machine = price.attr("content") ?? "";
  if (
    heading.length !== 1 ||
    !generalPass(label, year) ||
    price.length !== 1 ||
    !amountMinor ||
    !/^\d{1,4}(?:\.\d{1,2})?$/.test(machine) ||
    Math.round(Number(machine) * 100) !== amountMinor
  )
    throw new Error("Rock Imperium listed price not confirmed");
  return {
    festivalSlug: source.festivalSlug,
    editionYear: year,
    sourceUrl: product.url,
    observedAt,
    offers: [
      {
        key: `rock-imperium-${year}-standard_pass`,
        kind: "standard_pass",
        label,
        status: "unknown",
        price: { amountMinor, currency: "EUR", fees: "unknown" },
        saleDateText: null,
        sourceUrl: product.url,
        observedAt,
        excerpt: `${label}: ${visible}`,
      },
    ],
    warnings: [],
  };
}

export function extractRockImperiumCandidate(
  input: string,
  source: FestivalSource,
  fetchedAt: string,
): FestivalCandidate {
  let home = input;
  let documents: PassDocument[] = [];
  if (input.startsWith('{"kind":')) {
    const envelope = JSON.parse(input) as PassEnvelope;
    if (envelope.kind === envelopeKind) {
      home = envelope.home;
      documents = envelope.documents;
    }
  }
  const candidate: FestivalCandidate = {
    schemaVersion: INGESTION_SCHEMA_VERSION,
    festivalSlug: source.festivalSlug,
    sourceUrl: source.url,
    fetchedAt,
    evidence: [],
    warnings: [],
    observedEditionYears: [],
  };
  const add = (
    field: FieldEvidence["field"],
    value: string,
    document: PassDocument,
    excerpt: string,
  ) => {
    Object.assign(candidate, { [field]: value });
    candidate.evidence.push({
      field,
      sourceUrl: document.url,
      observedAt: fetchedAt,
      excerpt: excerpt.slice(0, 500),
    });
  };
  if (!currentTitle(home, source.editionYear)) {
    candidate.warnings.push("Rock Imperium homepage does not identify the requested edition");
    return candidate;
  }
  candidate.observedEditionYears = [source.editionYear];
  const months: Record<string, number> = {
    enero: 1,
    january: 1,
    febrero: 2,
    february: 2,
    marzo: 3,
    march: 3,
    abril: 4,
    april: 4,
    mayo: 5,
    may: 5,
    junio: 6,
    june: 6,
    julio: 7,
    july: 7,
    agosto: 8,
    august: 8,
    septiembre: 9,
    september: 9,
    octubre: 10,
    october: 10,
    noviembre: 11,
    november: 11,
    diciembre: 12,
    december: 12,
  };
  const date = title(home).match(/(?<![\d-])(\d{1,2}(?:-\d{1,2}){1,6})\s+([a-z]+)\s+(20\d{2})\b/i);
  const month = date && months[date[2].toLowerCase()];
  if (date && month && Number(date[3]) === source.editionYear) {
    const days = date[1].split("-").map(Number);
    const maxDay = new Date(Date.UTC(source.editionYear, month, 0)).getUTCDate();
    if (
      days.every((d) => d >= 1 && d <= maxDay) &&
      days.every((d, i) => i === 0 || d === days[i - 1] + 1)
    ) {
      add(
        "startDate",
        `${source.editionYear}-${String(month).padStart(2, "0")}-${String(days[0]).padStart(2, "0")}`,
        { url: source.url, html: home },
        title(home),
      );
      add(
        "endDate",
        `${source.editionYear}-${String(month).padStart(2, "0")}-${String(days.at(-1)).padStart(2, "0")}`,
        { url: source.url, html: home },
        title(home),
      );
    }
  }
  const articleUrl = findRockImperiumCollectedLineupArticle(home, documents, source);
  const articles = documents.filter((item) => item.url === articleUrl);
  const article = articles.length === 1 ? closingBill(articles[0], source.editionYear) : undefined;
  // An absent or unverified article contributes no lineup evidence and must
  // not put an independently verified ticket change into manual review.
  if (articleUrl && article) {
    candidate.lineup = article.names;
    candidate.artistListMode = "additive";
    candidate.lineupScope = "announcement";
    candidate.evidence.push({
      field: "lineup",
      sourceUrl: articleUrl,
      observedAt: fetchedAt,
      excerpt: article.excerpt,
    });
  }
  const landingUrl = findRockImperiumLanding(home, source);
  if (!landingUrl) {
    candidate.warnings.push("No unambiguous current Rock Imperium ticket gateway");
    return candidate;
  }
  // Keep the independently reviewed official gateway, never stale /en/tickets/.
  add(
    "ticketsUrl",
    source.url,
    { url: source.url, html: home },
    `Current official ticket gateway links to ${landingUrl}`,
  );
  const landing = documents.find((d) => d.url === landingUrl);
  if (!articleUrl && landing && announcementMarker.test(text(clean(landing.html)))) {
    const names = announcedArtists(landing, source.editionYear);
    if (names) {
      candidate.lineup = names;
      candidate.lineupScope = "announcement";
      candidate.status = "partial";
      const excerpt = `Current linked first-wave announcement: ${names.join(", ")}`;
      for (const field of ["lineup", "status"] as const)
        candidate.evidence.push({ field, sourceUrl: landing.url, observedAt: fetchedAt, excerpt });
    } else
      candidate.warnings.push(
        "Current Rock Imperium announcement is ambiguous or contains cancellation/replacement language",
      );
  }
  const product = linkedGeneralPass(landing, documents, source.editionYear);
  if (!product) {
    candidate.warnings.push("Current general-pass availability has not been uniquely verified");
    return candidate;
  }
  const $ = load(product.html);
  $(
    "script, style, template, noscript, nav, header, footer, [hidden], [inert], [aria-hidden='true']",
  ).remove();
  $("[style]").each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(element).attr("style") ?? ""))
      $(element).remove();
  });
  $("br").replaceWith(" ");
  const headings = $("h1"),
    h1 = text(headings.text());
  if (headings.length !== 1 || !generalPass(h1, source.editionYear)) {
    candidate.warnings.push("Linked Rock Imperium product is not the unique current general pass");
    return candidate;
  }
  const forms = $("form#add-to-cart-or-refresh");
  const form = forms.first();
  let validAction = false;
  try {
    const action = new URL(form.attr("action") ?? "", product.url);
    validAction =
      action.origin === "https://www.madnesslive.es" &&
      !action.username &&
      !action.password &&
      !action.search &&
      !action.hash &&
      /^\/(?:es\/carrito|en\/(?:cart|carrito))$/.test(action.pathname) &&
      form.attr("method")?.toLowerCase() === "post";
  } catch {
    /* Unsupported purchase destination remains reviewable. */
  }
  const buttons = form.find("button[data-button-action='add-to-cart']").filter((_, element) => {
    const button = $(element);
    return (
      button.attr("type")?.toLowerCase() === "submit" &&
      !button.is("[disabled], [aria-disabled='true']") &&
      !button.parents("[disabled], [aria-disabled='true']").length &&
      /^(?:comprar(?: entradas?)?|buy(?: tickets?)?)$/i.test(text(button.text()))
    );
  });
  const negativeStock =
    /\b(?:agotad[oa]s?|sin stock|fuera de stock|out of stock|sold\s*out|no disponibles?)\b/i;
  const contradictory =
    negativeStock.test(renderedTicketText(form)) ||
    negativeStock.test(renderedTicketText($("#product-availability")));
  if (forms.length === 1 && validAction && buttons.length === 1 && !contradictory) {
    add(
      "ticketStatus",
      "available",
      product,
      h1 + ": enabled current general-pass purchase form and " + text(buttons.text()),
    );
  } else {
    candidate.warnings.push(
      "Current general-pass purchase is hidden, disabled, ambiguous or contradicts availability",
    );
  }
  // Unranked first-wave subjects are additive; never replace billing or remove absent acts.
  return candidate;
}

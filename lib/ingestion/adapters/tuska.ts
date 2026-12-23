import postcss from "postcss";
import { z } from "zod";
import type { AnyNode } from "domhandler";
import { load, type CheerioAPI, type Cheerio } from "cheerio";
import { isCalendarDate } from "../../domain/edition-dates.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { FestivalSource } from "../types.ts";

export const TUSKA_SLUG = "tuska";
export const TUSKA_DOCUMENTS = "tuska-announcement-v1";
const origin = "https://tuska.fi";
const clean = (html: string) =>
  html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#(x[\da-f]+|\d+);/gi, (entity, value: string) => {
      const n =
        value[0].toLowerCase() === "x" ? Number.parseInt(value.slice(1), 16) : Number(value);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
const attr = (tag: string, name: string) =>
  tag
    .match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"))
    ?.slice(1)
    .find((v) => v !== undefined);

export function tuskaArticleUrl(value: string, year: number): string | undefined {
  try {
    const url = new URL(value, origin);
    if (
      url.origin === origin &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      new RegExp(`^/(?:en/)?tuska-${year}-[a-z0-9-]+/$`).test(url.pathname)
    )
      return url.href;
  } catch {
    /* Not an official announcement. */
  }
  return undefined;
}

export function isTuskaHomepage(source: FestivalSource): boolean {
  return (
    source.festivalSlug === TUSKA_SLUG &&
    source.strategies.includes("official_markup") &&
    !source.fetchUrl &&
    !source.followLinkPattern &&
    [origin + "/", origin + "/en/"].includes(source.url)
  );
}

export function tuskaTicketsUrl(home: string, source: FestivalSource): string | undefined {
  const expected = source.url.endsWith("/en/") ? origin + "/en/tickets/" : origin + "/liput/";
  return [...clean(home).matchAll(/<a\b([^>]*)>/gi)].some((a) => {
    try {
      return new URL(attr(a[1], "href") ?? "", source.url).href === expected;
    } catch {
      return false;
    }
  })
    ? expected
    : undefined;
}

function confirmsSale(lead: string, year: number, endDate: string) {
  const sale = `Kaikki lipputyypit vuoden ${year} Tuskaan ovat nyt myynnissä!`;
  if (lead === sale || lead === `All tickets for Tuska ${year} are now on sale!`) return true;
  const notice = `${sale} HUOM! Lippu.fi:stä voit ostaa ja päivittää Tuska-lippuja vain `;
  if (!lead.startsWith(notice)) return false;
  const cutoff = lead
    .slice(notice.length)
    .match(
      /^(\d{1,2})\.(\d{1,2})\.(20\d{2}) klo (\d{1,2})\.(\d{2}) asti\. Muuten lipunmyynti jatkuu normaalisti\.$/,
    );
  if (!cutoff) return false;
  const [, day, month, yyyy, hour, minute] = cutoff;
  // A distributor can close in the preceding sales season. Its cutoff is
  // not a deadline for the other seller, even if it has already elapsed.
  const date = `${yyyy}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return (
    isCalendarDate(date) &&
    Number(yyyy) >= year - 1 &&
    date <= endDate &&
    Number(hour) < 24 &&
    Number(minute) < 60
  );
}

const unavailable = /sold[\s_-]*out|loppuun[\s_-]*myyty|myyty[\s_-]*loppuun|disabled|unavailable/i;
const finnishRestriction =
  /ei (?:ole )?(?:enää )?(?:myynnissä|saatavilla)|myynti (?:on )?(?:alkaa|päättynyt|suljettu|keskeytetty)/i;
const englishRestriction =
  /(?:not|no longer) (?:available|on sale)|sales? (?:\w+ ){0,3}(?:starts?|ended|closed|suspended|paused|stopped)/i;

function restricted(text: string) {
  const value = text.replace(/\s+/g, " ");
  return (
    unavailable.test(value) || finnishRestriction.test(value) || englishRestriction.test(value)
  );
}

function hasRestriction(scope: Cheerio<AnyNode>, tier?: string) {
  if (restricted(renderedTicketText(scope))) return true;
  return scope
    .find("*")
    .addBack()
    .toArray()
    .some((node) => {
      if (!("attribs" in node)) return false;
      return Object.entries(node.attribs).some(([key, value]) => {
        if (tier && (key === "data-group-name" || key === "data-ticket-name"))
          return value !== tier;
        if (/^data-(?:sold-out|soldout|unavailable|disabled)$/.test(key))
          return !/^(?:false|0)$/i.test(value.trim());
        if (/^data-(?:available|on-sale|enabled)$/.test(key))
          return !/^(?:true|1)$/i.test(value.trim());
        if (/^data-(?:status|stock|availability|sale-status|ticket-status)$/.test(key))
          return !/^(?:available|on[ _-]?sale|in[ _-]?stock|active)$/i.test(value.trim());
        return restricted(value);
      });
    });
}

// No browser cascade is available. Treat inline presentation overrides as
// unverified unless they are known not to conceal the evidence.
function safePresentation(style: string) {
  return style.split(";").every((part) => {
    const value = part.trim();
    return (
      !value ||
      /^--[\w-]+\s*:/.test(value) ||
      (/^opacity\s*:\s*(?:1(?:\.0+)?|0?\.\d{1,8})$/i.test(value) &&
        Number(value.split(":")[1]) > 0) ||
      /^display\s*:\s*(?:inline|block|inline-block|flex|grid)$/i.test(value)
    );
  });
}

// Evaluate embedded visibility rules before dropping stylesheet text. Bound
// selector complexity and fail closed on unsupported visibility controls.
function markConcealedEvidence($: CheerioAPI) {
  const hidden = new Set<AnyNode>();
  let count = 0;
  try {
    for (const style of $("style").toArray()) {
      const sheet = postcss.parse($(style).text());
      sheet.walkAtRules((rule) => {
        if (/^import$/i.test(rule.name)) throw new Error("Unresolved import");
      });
      sheet.walkRules((rule) => {
        // A pseudo-element is not the element whose text supplies evidence.
        const selector = rule.selectors
          .filter((item) => !/::(?:before|after)$/i.test(item))
          .join(",");
        if (!selector) return;
        const risky = rule.nodes.some((node) => {
          if (node.type !== "decl" || node.prop.startsWith("--")) return false;
          const prop = node.prop.toLowerCase();
          if (prop === "font-size") return !/^[1-9]\d*(?:\.\d+)?(?:px|rem|em|%)$/i.test(node.value);
          return (
            /^(?:display|visibility|content-visibility|opacity|color|clip|filter|transform|text-indent)/.test(
              prop,
            ) ||
            /^(?:text-decoration|pointer-events|mask|all|animation|-webkit-text-fill-color|scale|translate)/.test(
              prop,
            )
          );
        });
        if (!risky) return;
        if (
          ++count > 128 ||
          selector.length > 512 ||
          /[\\&]|:has\s*\(/i.test(selector) ||
          (count === 1 && $("*").length > 4096)
        )
          throw new Error("Unsupported selector");
        for (const node of $.root().find(selector).toArray()) hidden.add(node);
      });
    }
  } catch {
    return false;
  }
  for (const node of hidden) $(node).attr("hidden", "");
  $("script,style").remove();
  return true;
}

function inactive(el: Cheerio<AnyNode>) {
  return (
    el.is("[hidden], [disabled], [inert], [popover], template, noscript, del, s, strike") ||
    el.is("details:not([open]), dialog:not([open])") ||
    [el.attr("aria-disabled"), el.attr("aria-hidden")].some(
      (value) => value?.trim().toLowerCase() === "true",
    ) ||
    !safePresentation(el.attr("style") ?? "") ||
    /(?:^|\s)(?:is-)?(?:hidden|invisible|d-none|sr-only|visually-hidden)(?:\s|$)/i.test(
      el.attr("class") ?? "",
    ) ||
    unavailable.test(el.attr("class") ?? "")
  );
}

// A hidden fragment cannot supply a required word, or conceal a conflicting notice.
// Empty decorative icons in the seller link do not contribute text.
function confirmedText($: CheerioAPI, scope: Cheerio<AnyNode>) {
  if (
    scope.length !== 1 ||
    scope
      .parents()
      .addBack()
      .toArray()
      .some((node) => inactive($(node)))
  )
    return "";
  if (
    scope
      .find("*")
      .toArray()
      .some((node) => inactive($(node)) && $(node).text().trim())
  )
    return "";
  return renderedTicketText(scope);
}

// Keep general notices and status attributes on the full sales path. Other
// panels, selector labels and the FAQ do not describe the selected offer.
function clearSaleSection(section: Cheerio<AnyNode>) {
  const common = section.clone();
  common
    .find("section[data-ticket-info-panel], button.ticket-info__group-tab, .ticket-info__faq")
    .remove();
  if (hasRestriction(common)) return false;
  common.find("h2.ticket-info__title, div.ticket-info__lead.entry-content").remove();
  return renderedTicketText(common) === "";
}

function ordinaryGroup($: CheerioAPI, card: Cheerio<AnyNode>, tier: string) {
  const panel = card.closest("section.ticket-info__group-panel[data-ticket-info-panel]");
  const label = panel.children(".ticket-info__group-label");
  const id = panel.attr("id");
  const tabId = panel.attr("aria-labelledby");
  if (!id || !tabId || confirmedText($, label) !== tier) return false;
  // Exclude only groups positively identified as a different tier. A second
  // ordinary panel may have a status suffix instead of the plain heading.
  const otherTier =
    /^(?:[12] (?:PÄIVÄÄ?|DAYS?)|VIP(?:[- ](?:LIPUT|TICKETS))?|.*\(TUSKA VIP\))(?=\s|$)/i;
  for (const node of $("section[data-ticket-info-title] section[data-ticket-info-panel]")
    .not(panel)
    .toArray()) {
    const other = $(node);
    const labels = other.find(".ticket-info__group-label, h3");
    const names = labels.length
      ? labels.toArray().map((el) => $(el).text().trim())
      : [other.text().trim()];
    if (!names.every((name) => otherTier.test(name))) return false;
  }
  // Check group notices independently of individual cards and other tiers.
  const group = panel.clone();
  group.find("section[data-ticket-info-panel]").remove();
  // The ordinary panel has one offer. Never discard an annotated or
  // contradictory second card just because its heading is not an exact match.
  const offers = group.find("article.ticket-info__ticket");
  if (offers.length !== 1) return false;
  offers.remove();
  if (hasRestriction(group, tier) || renderedTicketText(group) !== tier) return false;
  const tab = $("section[data-ticket-info-title] button.ticket-info__group-tab").filter(
    (_, node) => $(node).attr("id") === tabId || $(node).attr("aria-controls") === id,
  );
  return (
    tab.length === 1 &&
    tab.attr("id") === tabId &&
    tab.attr("aria-controls") === id &&
    tab.attr("data-panel-id") === id &&
    tab.attr("data-group-name") === tier &&
    confirmedText($, tab) === tier &&
    tab.attr("aria-label") === `Suodata lippuryhmä: ${tier}` &&
    !hasRestriction(tab, tier)
  );
}

function hasWeekendSale($: CheerioAPI, year: number) {
  const cards = $("section[data-ticket-info-title] article.ticket-info__ticket").filter((_, node) =>
    /^(?:3 PÄIVÄÄ|3 DAYS)$/.test($(node).find("h3").text().trim()),
  );
  if (cards.length !== 1) return false;
  const heading = cards.find("h3");
  const tier = confirmedText($, heading);
  const days = cards.find(".ticket-info__ticket-short");
  const price = cards.find(".ticket-info__ticket-price");
  if (
    !tier ||
    !ordinaryGroup($, cards, tier) ||
    confirmedText($, days) !== (tier === "3 DAYS" ? "FRI-SUN" : "PE-SU") ||
    !/^(?:€\s*[1-9]\d*(?:[.,]\d{2})?|[1-9]\d*(?:[.,]\d{2})?\s*€)$/.test(confirmedText($, price))
  )
    return false;
  // A restriction within the other seller's link does not describe the card.
  const evidence = cards.clone();
  evidence
    .find('a.ticket-info__ticket-link[data-link-label="Lippu.fi"][href^="https://www.lippu.fi/"]')
    .remove();
  if (hasRestriction(evidence, tier)) return false;
  // Only discard the known informational copy. Any changed description,
  // including new stock or edition wording, needs review before publication.
  const details = evidence.find(".ticket-info__ticket-details[hidden]");
  const toggle = evidence.find("button.ticket-info__details-toggle");
  const description =
    tier === "3 DAYS"
      ? "Three-day ticket for the entire weekend. " +
        "Includes access to the festival area on all event days with a single wristband."
      : "Kolmen päivän lippu koko viikonlopulle. " +
        "Sisältää pääsyn festivaalialueelle kaikille tapahtumapäiville yhdellä rannekkeella.";
  if (details.length && (details.length !== 1 || renderedTicketText(details) !== description))
    return false;
  if (
    toggle.length &&
    (toggle.length !== 1 ||
      renderedTicketText(toggle) !== (tier === "3 DAYS" ? "More info" : "Lisätietoa"))
  )
    return false;
  details.remove();
  toggle.remove();
  evidence.find("h3, .ticket-info__ticket-short, .ticket-info__ticket-price").remove();
  if (renderedTicketText(evidence) !== "Tiketti") return false;
  const links = cards.find("a.ticket-info__ticket-link").filter((_, node) => {
    try {
      const url = new URL($(node).attr("href") ?? "");
      return (
        url.origin === "https://www.tiketti.fi" &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        new RegExp(
          `^/tuska-festival-${year}-suvilahti-helsinki-(?:lippuja|tickets)/[0-9]+/?$`,
        ).test(url.pathname)
      );
    } catch {
      return false;
    }
  });
  return (
    links.length === 1 &&
    links.attr("data-link-label") === "Tiketti" &&
    links.attr("data-group-name") === tier &&
    links.attr("data-ticket-name") === tier &&
    links.attr("aria-label") === `Tiketti: ${tier}, ${tier}` &&
    confirmedText($, links) === "Tiketti"
  );
}

const helsinkiDay = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Helsinki",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const observation = z.iso.datetime({ offset: true });

function ticketFacts(
  document: { url: string; html: string } | undefined,
  source: FestivalSource,
  endDate: string,
  fetchedAt: string,
) {
  if (!document) return {};
  const $ = load(document.html);
  const visible = markConcealedEvidence($);
  const canonical = $('link[rel="canonical"]');
  const section = $("section[data-ticket-info-title]");
  const title = section.attr("data-ticket-info-title")?.trim() ?? "";
  const visibleTitle = section.find("h2.ticket-info__title");
  const intro = section.find("div.ticket-info__lead.entry-content");
  const lead = confirmedText($, intro);
  const fail = () => ({
    warning: "Tuska ticket page has no trustworthy current sale status; review required",
  });
  if (
    !visible ||
    canonical.length !== 1 ||
    canonical.attr("href") !== document.url ||
    section.length !== 1 ||
    confirmedText($, visibleTitle) !== title ||
    !lead ||
    ![
      `Liput vuoden ${source.editionYear} Tuskaan`,
      `Tickets to Tuska ${source.editionYear}`,
    ].includes(title)
  )
    return fail();
  const ticketsUrl = document.url;
  if (
    [
      `Tuska ${source.editionYear} is sold out!`,
      `Tuska ${source.editionYear} on loppuunmyyty!`,
    ].includes(lead)
  )
    return { ticketsUrl, ticketStatus: "sold_out" as const, ticketsExcerpt: lead };
  if (
    !isCalendarDate(endDate) ||
    !endDate.startsWith(`${source.editionYear}-`) ||
    !observation.safeParse(fetchedAt).success ||
    helsinkiDay.format(Date.parse(fetchedAt)) > endDate ||
    !confirmsSale(lead, source.editionYear, endDate) ||
    !clearSaleSection(section) ||
    !hasWeekendSale($, source.editionYear)
  )
    return fail();
  return {
    ticketsUrl,
    ticketStatus: "available" as const,
    ticketsExcerpt: `${lead} Current official weekend ticket card links to Tiketti.`,
  };
}

export function discoverTuskaAnnouncement(html: string, year: number): string | undefined {
  const visible = clean(html).replace(/<(nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const main =
    [...visible.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section>/gi)].find(
      (m) =>
        attr(m[1], "class")?.split(/\s+/).includes("block-article-highlights") &&
        /^(?:News|Uutiset)$/i.test(text(m[2].match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "")),
    )?.[2] ?? "";
  // Official news cards are newest first. Never use concert cards, archives,
  // script data or footer links to select a festival announcement.
  for (const a of main.matchAll(/<a\b([^>]*)>/gi)) {
    if (!attr(a[1], "class")?.split(/\s+/).includes("card-link-overlay")) continue;
    const url = tuskaArticleUrl(attr(a[1], "href") ?? "", year);
    if (url) return url;
  }
  return undefined;
}

export function tuska(input: string, source: FestivalSource, fetchedAt: string) {
  let home = input;
  let article: { url: string; html: string } | undefined;
  let tickets: { url: string; html: string } | undefined;
  if (input.trimStart().startsWith("{")) {
    try {
      const envelope = JSON.parse(input);
      if (
        envelope.kind !== TUSKA_DOCUMENTS ||
        typeof envelope.home !== "string" ||
        !isTuskaHomepage(source) ||
        (envelope.article &&
          (typeof envelope.article.html !== "string" ||
            !tuskaArticleUrl(envelope.article.url, source.editionYear) ||
            discoverTuskaAnnouncement(envelope.home, source.editionYear) !==
              envelope.article.url)) ||
        (envelope.tickets &&
          (typeof envelope.tickets.html !== "string" ||
            tuskaTicketsUrl(envelope.home, source) !== envelope.tickets.url))
      )
        return undefined;
      home = envelope.home;
      article = envelope.article;
      tickets = envelope.tickets;
    } catch {
      return undefined;
    }
  }
  const date = text(clean(home).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").match(
    /Tuska Festival\s*[-–—]\s*(\d{1,2})\.[–-](\d{1,2})\.(\d{1,2})\.(20\d{2})/i,
  );
  if (!date) return undefined;
  const endDate = `${date[4]}-${date[3].padStart(2, "0")}-${date[2].padStart(2, "0")}`;
  const result = {
    startDate: `${date[4]}-${date[3].padStart(2, "0")}-${date[1].padStart(2, "0")}`,
    endDate,
    excerpt: date[0],
    ...ticketFacts(tickets, source, endDate, fetchedAt),
  };
  if (!article) return result; // Preserve the older date-only landing page.
  const fail = () => ({
    ...result,
    warning: "Tuska announcement has no trustworthy current-edition day bill; review required",
  });
  if (Number(date[4]) !== source.editionYear) return fail();
  const document = clean(article.html);
  const canonical = [...document.matchAll(/<link\b[^>]*>/gi)].find(
    (m) => attr(m[0], "rel") === "canonical",
  );
  if (
    !canonical ||
    tuskaArticleUrl(attr(canonical[0], "href") ?? "", source.editionYear) !== article.url
  )
    return fail();
  const main = document.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? "";
  const body =
    [...main.matchAll(/<section\b([^>]*)>([\s\S]*?)<\/section>/gi)].find((m) =>
      attr(m[1], "class")?.split(/\s+/).includes("block-content-wrapper"),
    )?.[2] ?? "";
  const heading = text(body.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? "");
  if (
    !new RegExp(`^Tuska ${source.editionYear}:`, "i").test(heading) ||
    /\b20\d{2}\b/g.test(heading.replace(String(source.editionYear), ""))
  )
    return fail();
  const lines = body
    .replace(/<br\s*\/?\s*>|<\/p>/gi, "\n")
    .split("\n")
    .map(text)
    .filter(Boolean);
  const start = lines.findIndex((line) =>
    new RegExp(
      "^(?:Vahvistuneet Tuska " +
        `${source.editionYear}` +
        " -esiintyjät esiintymispäivittäin:|Confirmed Artists for Tus" +
        "ka " +
        `${source.editionYear}` +
        " according to the show day)$",
      "i",
    ).test(line),
  );
  const stop = lines.findIndex(
    (line, i) =>
      i > start &&
      /^(?:Tarkat soittoaikataulut|Exact show times will be announced later)/i.test(line),
  );
  if (start < 0 || stop < 0) return fail();
  const groups: { date: string; weekday: number; rows: string[][] }[] = [];
  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const finnish = [
    "Sunnuntai",
    "Maanantai",
    "Tiistai",
    "Keskiviikko",
    "Torstai",
    "Perjantai",
    "Lauantai",
  ];
  for (const line of lines.slice(start + 1, stop)) {
    const day = line.match(
      /^(Friday|Saturday|Sunday|Perjantai|Lauantai|Sunnuntai) (\d{1,2})\.(\d{1,2})\.(20\d{2})$/i,
    );
    if (day) {
      const weekday =
        [...weekdays, ...finnish].findIndex((name) => name.toLowerCase() === day[1].toLowerCase()) %
        7;
      groups.push({
        date: `${day[4]}-${day[3].padStart(2, "0")}-${day[2].padStart(2, "0")}`,
        weekday,
        rows: [],
      });
    } else {
      const names = line.split(/,\s*/);
      if (
        !groups.length ||
        names.some(
          (name) => !name || name.length > 100 || /[<>:;!?€]|\b20\d{2}\b|tickets|liput/i.test(name),
        )
      )
        return fail();
      groups.at(-1)!.rows.push(names);
    }
  }
  if (
    groups.length !== 3 ||
    groups[0].date !== result.startDate ||
    groups.at(-1)!.date !== result.endDate ||
    groups.some(
      (g, i) =>
        !g.rows.length ||
        g.rows[0].length !== 1 ||
        new Date(g.date + "T00:00:00Z").getUTCDay() !== g.weekday ||
        (i > 0 && Date.parse(g.date) - Date.parse(groups[i - 1].date) !== 86400000),
    )
  )
    return fail();
  const headliners = groups.map((g) => g.rows[0][0]);
  const lineup = groups.flatMap((g) => g.rows.slice(1).flat());
  const names = [...headliners, ...lineup];
  if (
    !lineup.length ||
    names.length > 150 ||
    new Set(names.map((n) => n.toLowerCase())).size !== names.length
  )
    return fail();
  return {
    ...result,
    headliners,
    lineup,
    status: "partial" as const,
    editionYear: source.editionYear,
    artistListMode: "additive" as const,
    lineupScope: "announcement" as const,
    lineupSourceUrl: article.url,
    excerpt: `Tuska ${source.editionYear}: ${names.join(", ")}`,
  };
}

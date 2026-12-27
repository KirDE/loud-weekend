import type { CheerioAPI } from "cheerio";
import { loadPage } from "../recipes/page-branches.ts";
import type { RecipeBinding } from "../recipes/schema.ts";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import type { RecipeProgramDocument } from "./protocol.ts";

type CheckedField = "startDate" | "endDate" | "ticketsUrl";
type Published = {
  startDate: string | null;
  endDate: string | null;
  tickets?: { ticketsUrl: string | null };
};
type Page = RecipeProgramDocument & { html?: CheerioAPI };

/** Official pages use these languages. Intl supplies the month names in both grammatical forms. */
const pageLanguages =
  "en de fr nl es pt it da sv nb fi pl cs sk hu hr sl et lv lt ro ru uk el tr bg sr".split(" ");
const plain = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").toLowerCase();

function monthNames(month: number) {
  const date = new Date(Date.UTC(2024, month - 1, 15));
  const names = pageLanguages.flatMap((language) =>
    (["long", "short"] as const).flatMap((style) =>
      [{ month: style }, { month: style, day: "numeric" as const }].flatMap((options) =>
        new Intl.DateTimeFormat(language, { ...options, timeZone: "UTC" })
          .formatToParts(date)
          .flatMap(({ type, value }) => (type === "month" ? plain(value).replace(/\.$/u, "") : [])),
      ),
    ),
  );
  return [...new Set(names)].filter((name) => /^\p{L}[\p{L}\p{M}]*$/u.test(name));
}

/** Latvian and Estonian dates decline the month: "jūnijā", "aprīļa", "juunil". Intl has only the basic form. */
export function declinedMonth(month: number) {
  const date = new Date(Date.UTC(2024, month - 1, 15));
  const [latvian, estonian] = ["lv", "et"].map((language) =>
    plain(new Intl.DateTimeFormat(language, { month: "long", timeZone: "UTC" }).format(date)),
  );
  const stem = latvian.replace(/i?s$/u, "").replace(/l$/u, "[lļ]");
  return `(?:${stem}(?:am?|ā|im?|ī|u)|${estonian.replace(/e?([^i])$/u, "$1i")}(?:l[et]?|ni|st)?)`;
}

/**
 * A numeric date with the year last, which stays as it is, or with the year first, also as a range: "2027.06.24-26".
 * A year can also end a heading before a day-first date: "Festival 2027. 5. 6. – 7. 6." or "Festival 2027. 5. 6. 2027."
 * After a spaced dash only a number with a full stop ends a range: "– 26.", not "- 18:00" or "- 20 bands".
 */
const numericDate = new RegExp(
  String.raw`(?<!\d)(?:\d{1,2}(?<mark>[./-]) ?\d{1,2}\k<mark> ?\d{4}|` +
    String.raw`(?<year>\d{4})(?<gap>[./-] ?)(?<month>0?\d|1[0-2])\k<gap>(?<day>\d{1,2})` +
    String.raw`(?!\. ?[-–—] ?\d{1,2}\. \d{1,2}(?!\d)|(?:[ ./–—-]{1,4}\d{1,4}){0,12}\. \d{4}(?!\d|[./-] ?\d))` +
    String.raw`(?:\.?(?:[-–—]| ?[-–—] ?(?=\d{1,2}\.))(?<end>\d{1,2})(?!\d|\.? ?[./:-] ?\d))?)(?!\d)`,
  "gu",
);

/** Writes "2027.06.24-26" as "24.06.2027-26.06.2027" and leaves out year-first dates of other years. */
export function dayFirst(text: string, wantedYear: number) {
  return text.replace(numericDate, (date, ...match) => {
    const { year, month, day, end } = match.at(-1) as Record<string, string | undefined>;
    if (!year) return date;
    if (Number(year) !== wantedYear) return "|";
    return `${day}.${month}.${year}` + (end ? `-${end}.${month}.${year}` : "");
  });
}

/** The day stands next to its month, also as part of a range such as "10.-12. June". */
function showsDate(page: Page, value: string) {
  if (page.body.includes(value) || page.body.includes(value.replaceAll("-", ""))) return true;
  const text = plain(page.html ? renderedTicketText(page.html.root()) : page.body);
  const [year, month, day] = value.split("-").map(Number);
  if (!new RegExp(`(?<!\\d)${year}(?!\\d)`, "u").test(text)) return false;
  const dayNumber = `(?<!\\d)0?${day}(?!\\d)`;
  const name = `(?<!\\p{L})(?:${monthNames(month).join("|")})(?!\\p{L})`;
  const numeric = `${dayNumber}\\.?(?: ?[-–—] ?\\d{1,2}\\.?)? ?[./-] ?0?${month}(?!\\d)`;
  // Some case forms are words elsewhere, as in "Mail: info@...". So a full stop precedes and no ":" or "@" follows.
  const declined =
    `${dayNumber}(?:\\.?(?: ?[-–—,] ?| (?:līdz|kuni|un|ja) )\\d{1,2}){0,9}` +
    `\\. ?${declinedMonth(month)}(?![\\p{L}:@])`;
  return (
    new RegExp(numeric, "u").test(dayFirst(text, year)) ||
    [`${dayNumber}.{0,40}?${name}`, `${name}.{0,40}?${dayNumber}`, declined].some((pattern) =>
      new RegExp(pattern, "u").test(text),
    )
  );
}

function showsLink({ url, body, format, html }: Page, value: string) {
  if (url === value) return true;
  if (!html) return format === "json" && body.replaceAll("\\/", "/").includes(`"${value}"`);
  const base = URL.parse(html("base[href]").attr("href") ?? "", url)?.href ?? url;
  return html("a[href], form[action]")
    .toArray()
    .some((node) => {
      const target = html(node).attr("href") ?? html(node).attr("action") ?? "";
      return URL.parse(target.trim(), base)?.href === value;
    });
}

/**
 * The author of a new check also wrote the parser, so their agreement proves nothing. Returns the
 * changed dates and ticket link that no captured page shows. The reviewed binding may name the link itself.
 */
export function factsMissingFromPages(
  value: unknown,
  documents: readonly RecipeProgramDocument[],
  binding: RecipeBinding,
  published: Published,
): CheckedField[] {
  const candidate = (value as { candidate?: Partial<Record<CheckedField, unknown>> } | null)
    ?.candidate;
  if (!candidate) return [];
  const known = { ...published, ticketsUrl: published.tickets?.ticketsUrl };
  const reviewedLinks = [
    binding.ticketSupplement?.purchaseUrl,
    ...(binding.pageSequence?.routes ?? []).map((route) =>
      "inventory" in route ? route.inventory?.purchaseUrl : undefined,
    ),
  ];
  const pages: Page[] = documents.map((document) => ({
    ...document,
    ...(document.format === "html" && { html: loadPage(document.body) }),
  }));
  return (["startDate", "endDate", "ticketsUrl"] as const).filter((field) => {
    const fact = candidate[field];
    if (typeof fact !== "string" || fact === known[field]) return false;
    if (field !== "ticketsUrl") return !pages.some((page) => showsDate(page, fact));
    return !reviewedLinks.includes(fact) && !pages.some((page) => showsLink(page, fact));
  });
}

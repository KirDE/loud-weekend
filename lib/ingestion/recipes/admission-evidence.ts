import type { CheerioAPI } from "cheerio";
import { renderedTicketText } from "../rendered-ticket-text.ts";
import { calendarInterval } from "./closed-date-range.ts";
import {
  everyBranch,
  nestsWithinLimit,
  removeBranches,
  type KnownBranches,
} from "./page-branches.ts";
import type { RecipeStep } from "./schema.ts";

type Selection = ReturnType<CheerioAPI>;
type Admission = NonNullable<RecipeStep["fields"]["ordinaryAdmission"]>;
type PricedProducts = Extract<Admission, { kind: "pricedProducts" }>;

const englishMonths = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const text = (value: string) => value.normalize("NFC").replace(/\s+/gu, " ").trim();

export function htmlChildren(root: Selection, path: string) {
  return path.split(" > ").reduce((matches, part) => matches.children(part), root);
}

const noHiddenClasses: string[] = [];
// Keyed by the class list itself: pass the same array for every element of a page.
const visibleBranches = new WeakMap<string[], KnownBranches>();
const enabledBranches: KnownBranches = new WeakMap();

export function admissionVisible(
  html: CheerioAPI,
  selection: Selection,
  hiddenClasses = noHiddenClasses,
) {
  const known = visibleBranches.get(hiddenClasses) ?? new WeakMap();
  visibleBranches.set(hiddenClasses, known);
  return everyBranch(selection, known, (node) => {
    const element = html(node);
    const style = element.attr("style") ?? "";
    return (
      !element.is("script,style,template,noscript,[hidden],[inert]") &&
      element.attr("aria-hidden")?.trim().toLowerCase() !== "true" &&
      !hiddenClasses.some((className) => element.hasClass(className)) &&
      !/(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/i.test(style) &&
      !/opacity\s*:\s*[+-]?(?:0+(?:\.0*)?|\.0+)(?:e[+-]?\d+)?%?\s*(?:;|!|$)/i.test(style)
    );
  });
}

export function admissionEnabled(html: CheerioAPI, selection: Selection) {
  return everyBranch(selection, enabledBranches, (node) => {
    const element = html(node);
    return (
      !element.is("[disabled]") && element.attr("aria-disabled")?.trim().toLowerCase() !== "true"
    );
  });
}

function visibleText(html: CheerioAPI, selection: Selection, hiddenClasses: string[] = []) {
  const copy = selection.clone();
  removeBranches(
    copy.find("*").filter((_, node) => !admissionVisible(html, html(node), hiddenClasses)),
  );
  return text(renderedTicketText(copy));
}

export function namedCalendarRange(year: number, name: string, first: number, last: number) {
  const month =
    englishMonths.findIndex((month) => [month, month.slice(0, 3)].includes(name.toLowerCase())) + 1;
  return calendarInterval(year, month, first, last);
}

export function readNamedDateRange(markers: string[]) {
  if (!markers.length || markers.length > 8) return;
  const intervals = markers.map((marker) => {
    const match = /^(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+([A-Za-z]+)\s+(20\d{2})$/.exec(marker);
    if (!match) return;
    const [, first, last, name, year] = match;
    return namedCalendarRange(Number(year), name, Number(first), Number(last));
  });
  const [first] = intervals;
  if (
    !first ||
    intervals.some(
      (range) => range?.startDate !== first.startDate || range.endDate !== first.endDate,
    )
  )
    return;
  return first;
}

type Product = {
  label: string;
  cardIndex: number;
  state: "available" | "soldOut" | "unknown";
  offer?: { rowIndex: number; price: string; seller: string };
};

function trustedPurchase(html: CheerioAPI, anchor: Selection, rule: PricedProducts) {
  if (!anchor.is("a[href]") || !admissionEnabled(html, anchor)) return;
  try {
    const href = new URL(anchor.attr("href") ?? "");
    if (
      href.origin === rule.sellerOrigin &&
      !href.username &&
      !href.password &&
      !href.hash &&
      href.pathname.startsWith(rule.sellerPathPrefix) &&
      /^[A-Za-z0-9]+\/?$/.test(href.pathname.slice(rule.sellerPathPrefix.length))
    )
      return href.origin + href.pathname;
  } catch {
    return;
  }
}

function readPoundAmount(price: string) {
  const match = /^£\s*([1-9]\d{0,6})(?:\.(\d{2}))?$/.exec(price);
  if (!match) return;
  const [, pounds, pence = "00"] = match;
  return { price, pence: Number(pounds) * 100 + Number(pence) };
}

export function readPricedProducts(
  html: CheerioAPI,
  section: Selection,
  rule: PricedProducts,
  interval: NonNullable<ReturnType<typeof readNamedDateRange>>,
  keepMissingSectionAsUnknown = false,
) {
  const classes = rule.hiddenClasses ?? [];
  const products: Product[] = [];
  const labels = new Map(
    rule.productLabels.map((label) => [text(label).toLowerCase(), text(label)]),
  );
  const fullPriceLabels = new Set(rule.fullPriceLabels.map((label) => text(label).toLowerCase()));
  const cardSection = rule.cardSection ? section.find(rule.cardSection) : section;
  if (cardSection.length > 1) return;
  if (!cardSection.length || !admissionVisible(html, cardSection, classes)) {
    if (keepMissingSectionAsUnknown)
      return { state: "unknown", products, missingLabels: [...labels.values()] } as const;
    return;
  }
  const cards = rule.cardSection
    ? cardSection.find(rule.cardSelector)
    : htmlChildren(cardSection, rule.cardSelector);
  const productCards = cards.filter(
    (_, node) => htmlChildren(html(node), rule.productSelector).length > 0,
  );
  if (cards.length > 32 || !nestsWithinLimit(productCards)) return;
  const visible = (_: number, element: Parameters<CheerioAPI>[0]) =>
    admissionVisible(html, html(element), classes);
  const field = (root: Selection, selector: string) => htmlChildren(root, selector).filter(visible);
  const checkout = (control: Selection) =>
    visibleText(html, control, classes).toLowerCase() === rule.buyText.toLowerCase()
      ? trustedPurchase(html, control, rule)
      : undefined;
  const dateMarker = new RegExp(`\\b${englishMonths[interval.month - 1]} ${interval.year}\\b`, "i");
  for (const [cardIndex, node] of cards.toArray().entries()) {
    const card = html(node);
    if (!admissionVisible(html, card, classes)) continue;
    const names = field(card, rule.productSelector);
    const label =
      names.length === 1 ? labels.get(visibleText(html, names, classes).toLowerCase()) : undefined;
    if (!label) continue;
    const product: Product = { label, cardIndex, state: "unknown" };
    products.push(product);
    const dates = field(card, rule.productDateSelector);
    const description = dates.length === 1 ? visibleText(html, dates, classes) : "";
    if (
      !dateMarker.test(description) ||
      /\b20\d{2}\b/.test(description.replaceAll(String(interval.year), ""))
    )
      continue;
    const stock = field(card, rule.stockSelector);
    if (stock.length !== 1) continue;
    const rows = field(card, rule.offerSelector);
    if (rows.length > 8) return;
    if (visibleText(html, stock, classes).toLowerCase() === rule.soldOutText.toLowerCase()) {
      const activePurchase = rows.toArray().some((row) =>
        field(html(row), rule.buySelector)
          .toArray()
          .some((node) => checkout(html(node))),
      );
      if (!activePurchase) product.state = "soldOut";
      continue;
    }
    let offer: (NonNullable<Product["offer"]> & { pence: number }) | undefined;
    for (const [rowIndex, node] of rows.toArray().entries()) {
      const row = html(node);
      const amounts = field(row, rule.priceSelector)
        .toArray()
        .map((node) => visibleText(html, html(node), classes));
      if (amounts.filter((value) => fullPriceLabels.has(value.toLowerCase())).length !== 1)
        continue;
      const prices = amounts.map(readPoundAmount).filter((amount) => amount !== undefined);
      const controls = field(row, rule.buySelector);
      if (prices.length !== 1 || controls.length !== 1) continue;
      const [{ price, pence }] = prices;
      const seller = checkout(controls);
      if (!seller) continue;
      if (offer && (offer.pence !== pence || offer.seller !== seller)) {
        offer = undefined;
        break;
      }
      offer ??= { rowIndex, price, pence, seller };
    }
    if (offer) {
      const { rowIndex, price, seller } = offer;
      product.state = "available";
      product.offer = { rowIndex, price, seller };
    }
  }
  const observed = new Set(products.map(({ label }) => label));
  const missingLabels = [...labels.values()].filter((label) => !observed.has(label));
  const state =
    products.length !== observed.size
      ? "unknown"
      : products.some(({ state }) => state === "available")
        ? "available"
        : missingLabels.length === 0 && products.every(({ state }) => state === "soldOut")
          ? "soldOut"
          : "unknown";
  return { state, products, missingLabels } as const;
}

import {
  isWeezeventStart,
  weezeventRenderAction,
  weezeventRoutes,
  weezeventRate,
  reduceWeezeventDocument,
  fetchWeezeventStock,
  type WeezeventScope,
  type WeezeventTransport,
} from "./providers/weezevent.ts";
import { z } from "zod";
import { load } from "cheerio";
import type { FestivalCandidate, FestivalSource } from "./types.ts";
import type { TicketObservation } from "./ticket-supplements.ts";
export const HEAVY_STOCK_DOCUMENTS = "heavy-public-initial-render-v1";
// Keep the reviewed public route fixed; event/rate observations come from the response.
export const HEAVY_WIDGET = "734dcd1a-6e7c-4465-b353-3bd5dcddd20b";
const eventId = 2166331;
const edition = 2027;
const eventName = `HEAVY WEEK-END ${edition}`;
export const heavyProvider: WeezeventScope = {
  provider: "weezevent",
  editionYear: edition,
  eventId,
  eventName,
  widget: HEAVY_WIDGET,
  category: "3-DAY PASS",
  subcategory: "STANDARD - SEATED / STANDING",
  rate: "3-DAY PASS - STANDARD - FREE SEATING/STANDING",
};
export const { widgetUrl: HEAVY_WIDGET_API, stockUrl: HEAVY_STOCK } =
  weezeventRoutes(heavyProvider);
export const HEAVY_PURCHASE = `https://widget.weezevent.com/ticket/${HEAVY_WIDGET}?locale=fr-fr`;

export function isHeavyStockSource(source: FestivalSource): boolean {
  return (
    source.festivalSlug === "heavy-weekend" &&
    source.url === "https://www.heavyweekend.live/" &&
    source.editionYear === edition &&
    source.strategies.includes("official_markup") &&
    !source.fetchUrl &&
    !source.followLinkPattern &&
    !source.strategies.includes("manual_review")
  );
}

const day = z.iso.date();
const text = (s: string) => s.replace(/\s+/g, " ").trim();
export const heavyRenderAction = (data: unknown) => weezeventRenderAction(data, heavyProvider);
export const reduceHeavyStockDocument = (body: string) =>
  reduceWeezeventDocument(body, heavyProvider);
export async function fetchHeavyStockDocument(transport: WeezeventTransport) {
  try {
    return await fetchWeezeventStock(heavyProvider, transport, HEAVY_STOCK_DOCUMENTS);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Weezevent "))
      throw new Error(error.message.replace(/^Weezevent /, "Heavy "));
    throw error;
  }
}
export function observeHeavyStock(
  body: string,
  dates?: Pick<FestivalCandidate, "startDate" | "endDate">,
): TicketObservation {
  const fail = (reason: string): TicketObservation => ({
    excerpt: "",
    warning: `Official heavy-weekend ticket source requires review: ${reason}`,
  });
  let doc;
  try {
    doc = JSON.parse(body);
  } catch {
    return fail("public render envelope invalid");
  }
  const m = doc?.meta;
  const primary = z.object({ startDate: day, endDate: day }).safeParse(dates);
  if (
    doc?.kind !== HEAVY_STOCK_DOCUMENTS ||
    doc.apiUrl !== HEAVY_WIDGET_API ||
    doc.renderUrl !== HEAVY_STOCK ||
    typeof doc.html !== "string" ||
    m?.widget !== HEAVY_WIDGET ||
    m.eventId !== eventId ||
    m.name !== eventName ||
    m.status !== "published" ||
    !isWeezeventStart(m.startDate, edition) ||
    m.currency !== "EUR" ||
    !primary.success ||
    m.startDate.slice(0, 10) !== primary.data.startDate ||
    Date.parse(primary.data.endDate) - Date.parse(primary.data.startDate) !== 2 * 86_400_000
  )
    return fail("current event/source/primary dates changed");
  let reduced;
  try {
    reduced = reduceHeavyStockDocument(doc.html);
  } catch {
    return fail("ordinary rate/category hidden or ambiguous");
  }
  const $ = load(reduced);
  $(
    "script,style,template,[hidden],[inert],[aria-hidden='true'],.hidden,.is--hidden,.d-none",
  ).remove();
  $("[style]").each((_, e) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(e).attr("style") ?? "")) $(e).remove();
  });
  let ordinary;
  try {
    ordinary = weezeventRate($, heavyProvider);
  } catch {
    return fail("ordinary rate/category hidden or ambiguous");
  }
  const { table, row, rateId } = ordinary;
  const select = row.find(`select#quantite_${rateId}[name='quantite_${rateId}']`),
    price = row.find(".billetterie_tb_prix .globalize[data-value]");
  const one = select.find("option[value='1']");
  const blocked =
    "[disabled],[aria-disabled='true'],[hidden],[inert],.disabled,.hidden,.is--hidden,.d-none";
  if (
    select.length !== 1 ||
    select.attr("data-ticket_id") !== String(rateId) ||
    select.val() !== "0" ||
    one.length !== 1 ||
    [table, row, select, one].some((e) => e.is(blocked) || e.parents(blocked).length) ||
    price.length !== 1 ||
    !/^\d+(?:\.\d+)?$/.test(price.attr("data-value") ?? "") ||
    !Number.isFinite(Number(price.attr("data-value"))) ||
    Number(price.attr("data-value")) <= 0 ||
    select.attr("data-prix") !== price.attr("data-value") ||
    select.attr("data-prix-affiche") !== price.attr("data-value") ||
    !/^€\d+(?:\.\d{2})?$/.test(text(price.text())) ||
    Number(text(price.text()).slice(1)) !== Number(price.attr("data-value")) ||
    /sold\s*out|unavailable|closed|complet|épuisé/i.test(text(row.text()))
  )
    return fail("ordinary unrestricted rate stock/quantity/price unavailable or conflicting");
  return {
    status: "available",
    ticketsUrl: HEAVY_PURCHASE,
    excerpt:
      `${eventName}; ordinary 3-DAY PASS STANDARD; event ${eventId}/rate ${rateId}; ` +
      `EUR ${price.attr("data-value")}; public initial render has enabled unselected quantity with option1; ` +
      "no ticket selected or reserved",
  };
}

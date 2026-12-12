import {
  PAYLOGIC_API as API,
  fetchPaylogicStock,
  paylogicRoutes,
  paylogicScope,
  paylogicPeriod as period,
  reducePaylogic,
  type PaylogicConfig,
} from "./providers/paylogic.ts";
import { z } from "zod";
import type { FestivalCandidate, FestivalSource } from "./types.ts";
import { isProvinssiAnnouncement, PROVINSSI_HOME } from "./adapters/provinssi.ts";
import type { TicketObservation, TicketPublicationPolicy } from "./ticket-supplements.ts";
export const PROVINSSI_SALE = "f20f4130e7bd49b99eeb38ad7236ccd9";
export const PROVINSSI_EVENT = "a406b7bdc0d74330bbb7a19e57766d96";
export const PROVINSSI_PRODUCT = "5fb581dd9f104d0298c11bf2f38e5b11";

const edition = 2027;
const eventName = "PROVINSSI " + edition;
const config = {
  provider: "paylogic",
  by: "event",
  eventName,
  eventId: PROVINSSI_EVENT,
  saleId: PROVINSSI_SALE,
  productId: PROVINSSI_PRODUCT,
  categoryId: "51df16042ca2429097b41a43feb2e105",
  subcategoryId: "ecb7c54a27d14cf787d4b7fd1953b01e",
} satisfies PaylogicConfig;
export const { saleUrl: PROVINSSI_SALE_API, stockUrl: PROVINSSI_STOCK } = paylogicRoutes(config);
export const PROVINSSI_SCOPE = paylogicScope(config);
export const PROVINSSI_PURCHASE = "https://provinssi.fi/en/tickets-2027";
export const PROVINSSI_DOCUMENTS = "provinssi-public-ordinary-stock-v1";
export function isProvinssiStockSource(source: FestivalSource): boolean {
  return (
    source.festivalSlug === "provinssi" &&
    source.url === "https://www.provinssi.fi/en/" &&
    source.editionYear === edition &&
    source.strategies.includes("official_markup")
  );
}

export function provinssiStockDatePrefix(startDate: string, endDate: string): string {
  return `${eventName}; ${startDate}–${endDate}; ordinary 3 DAYS;`;
}

const timestamp = z.iso.datetime({ offset: true });
const helsinki = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Helsinki",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function readEventDates(start: unknown, end: unknown) {
  if (
    typeof start !== "string" ||
    typeof end !== "string" ||
    !timestamp.safeParse(start).success ||
    !timestamp.safeParse(end).success
  )
    return;
  const startDate = helsinki.format(Date.parse(start)),
    endDate = helsinki.format(Date.parse(end));
  if (
    !startDate.startsWith(`${edition}-`) ||
    !endDate.startsWith(`${edition}-`) ||
    Date.parse(endDate) - Date.parse(startDate) !== 2 * 86_400_000 ||
    Date.parse(end) <= Date.now()
  )
    return;
  return { startDate, endDate };
}
const productUrl = `${API}/products/${PROVINSSI_PRODUCT}`;

export async function fetchProvinssiStock(fetchImpl: typeof fetch = fetch) {
  const { html, attempts } = await fetchPaylogicStock(config, fetchImpl);
  return { html: JSON.stringify({ kind: PROVINSSI_DOCUMENTS, ...JSON.parse(html) }), attempts };
}

export function reduceProvinssiStock(sale: unknown, store: unknown) {
  return { kind: PROVINSSI_DOCUMENTS, ...reducePaylogic(config, sale, store) };
}

export function observeProvinssiStock(
  body: string,
  primary?: Pick<FestivalCandidate, "startDate" | "endDate">,
): TicketObservation {
  const fail = (): TicketObservation => ({
    excerpt: "",
    warning:
      "Official provinssi ticket source requires review: " +
      "current ordinary public sale/product stock incomplete or conflicting",
  });
  let d;
  try {
    d = JSON.parse(body);
  } catch {
    return fail();
  }
  const s = d?.sale,
    st = d?.store,
    e = st?.event,
    p = st?.products?.[0],
    parent = st?.categories?.[0],
    cat = parent?.categories?.[0],
    i = cat?.items?.[0];
  const one = (min: any, max: any) =>
    (min === null || (Number.isSafeInteger(min) && min >= 0 && min <= 1)) &&
    (max === null || (Number.isSafeInteger(max) && max >= 1));
  const amount = (v: any) =>
    v?.currency === "EUR" &&
    typeof v.amount === "string" &&
    /^\d+\.\d{2}$/.test(v.amount) &&
    Number(v.amount) > 0
      ? Number(v.amount)
      : NaN;
  let selfSale;
  try {
    const u = new URL(st?.self);
    if (
      u.origin !== API ||
      u.pathname !== "/storefront" ||
      [...u.searchParams.keys()].join() !== "sale"
    )
      return fail();
    selfSale = u.searchParams.get("sale");
  } catch {
    return fail();
  }
  const dates = readEventDates(e?.event_start, e?.event_end);
  if (
    d?.kind !== PROVINSSI_DOCUMENTS ||
    d.scope?.namespace !== PROVINSSI_SCOPE.namespace ||
    d.scope?.productId !== PROVINSSI_PRODUCT ||
    Object.keys(d.scope ?? {}).length !== 2 ||
    d.saleApi !== PROVINSSI_SALE_API ||
    d.stockApi !== PROVINSSI_STOCK ||
    selfSale !== PROVINSSI_SALE_API ||
    !dates ||
    primary?.startDate !== dates.startDate ||
    primary.endDate !== dates.endDate ||
    s?.uid !== PROVINSSI_SALE ||
    s.event_uid !== PROVINSSI_EVENT ||
    s.state !== "Published" ||
    s.requires_approval !== false ||
    s.queue_enabled !== false ||
    !period(s.start_date, s.end_date) ||
    st?.is_sold_out !== false ||
    st.uses_vouchers !== false ||
    e?.uid !== PROVINSSI_EVENT ||
    e.title?.en !== eventName ||
    e.title.fi !== eventName ||
    e.sold_out !== false ||
    st.products?.length !== 1 ||
    p?.uid !== PROVINSSI_PRODUCT ||
    p.self !== productUrl ||
    p.event !== `${API}/events/${PROVINSSI_EVENT}` ||
    p.name?.en !== "3 DAYS" ||
    p.name.fi !== "3 PÄIVÄÄ" ||
    p.type !== "entrance" ||
    !period(p.sale_start, p.sale_end) ||
    p.separately_saleable !== true ||
    p.personalization_required !== false ||
    p.requires_membership !== false ||
    p.provides_membership !== false ||
    p.parents !== null ||
    p.combo !== null ||
    !one(p.min_per_order, p.max_per_order) ||
    st.categories?.length !== 1 ||
    parent?.uid !== config.categoryId ||
    // The exact category can have an undated display label; event identity and dates remain mandatory.
    !["PROVINSSI TICKETS", `PROVINSSI TICKETS ${edition}`].includes(parent.name?.en) ||
    parent.categories?.length !== 1 ||
    cat?.uid !== config.subcategoryId ||
    cat.name?.en !== "THREE DAYS" ||
    cat.items?.length !== 1 ||
    i?.product !== productUrl ||
    i.is_sold_out !== false ||
    i.available_in_secondary_sale !== false ||
    !one(i.min_quantity, i.max_quantity) ||
    !Array.isArray(i.combo) ||
    i.combo.length ||
    !Array.isArray(i.sections) ||
    i.sections.length ||
    !Number.isFinite(amount(p.price)) ||
    !Number.isFinite(amount(i.unit_price)) ||
    amount(i.total) !== amount(i.unit_price) ||
    !Number.isFinite(amount(i.price_breakdown?.unit_price_including_service_costs)) ||
    // Paylogic exposes either net or service-inclusive item prices. Both must
    // reconcile with the same product base and explicit service-cost breakdown.
    ![amount(p.price), amount(i.price_breakdown?.unit_price_including_service_costs)].includes(
      amount(i.unit_price),
    ) ||
    amount(i.price_breakdown?.unit_price_excluding_service_costs) !== amount(p.price) ||
    !Number.isFinite(amount(i.price_breakdown?.unit_price_service_costs)) ||
    Math.abs(
      amount(p.price) +
        amount(i.price_breakdown?.unit_price_service_costs) -
        amount(i.price_breakdown?.unit_price_including_service_costs),
    ) > 0.000001
  )
    return fail();
  return {
    status: "available",
    ticketsUrl: PROVINSSI_PURCHASE,
    corroboratePrimaryPurchaseLink: true,
    excerpt:
      `${provinssiStockDatePrefix(dates.startDate, dates.endDate)} namespace ${PROVINSSI_SCOPE.namespace}; ` +
      `product ${PROVINSSI_PRODUCT}; EUR ${i.price_breakdown.unit_price_including_service_costs.amount}; ` +
      "published current public sale, " +
      "exact ordinary category is_sold_out=false and single-ticket order allowed; no ticket selected/reserved",
  };
}

const same = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

export const provinssiStockPublication: TicketPublicationPolicy = {
  requiredFields: ["ticketStatus"],
  validatePrimary({ result, requestedUrl, candidateSlug, stored, evidence, edition }) {
    const observed = result.candidate;
    const { startDate, endDate } = observed;
    const provinssiStockDatesMatch =
      typeof startDate === "string" &&
      typeof endDate === "string" &&
      observed.evidence.some(
        (e) =>
          e.field === "ticketStatus" &&
          e.sourceUrl === PROVINSSI_STOCK &&
          e.excerpt?.startsWith(provinssiStockDatePrefix(startDate, endDate)),
      ) &&
      (["startDate", "endDate"] as const).every((dateField) => {
        const value = observed[dateField];
        const resultingDate =
          result.changes.find((change) => change.field === dateField)?.after ?? edition[dateField];
        return (
          typeof value === "string" &&
          value.startsWith(`${edition.year}-`) &&
          value === resultingDate &&
          value === stored[dateField] &&
          observed.evidence.some((e) => e.field === dateField && e.sourceUrl === PROVINSSI_HOME) &&
          evidence.some(
            (e) =>
              e.field === dateField &&
              e.sourceUrl === PROVINSSI_HOME &&
              same(e.observedValue, value),
          )
        );
      });
    const verifiedAnnouncement =
      candidateSlug === "provinssi" &&
      requestedUrl === PROVINSSI_HOME &&
      result.sourceUrl === PROVINSSI_HOME &&
      isProvinssiAnnouncement(result.candidate, edition.year) &&
      isProvinssiAnnouncement(stored, edition.year) &&
      (!observed.ticketSupplement || provinssiStockDatesMatch) &&
      result.changes.every(
        ({ field, kind }) =>
          (["ticketStatus", "ticketsUrl"].includes(field) &&
            observed.ticketSupplement &&
            stored.ticketSupplement) ||
          (["startDate", "endDate", "city", "lineup", "ticketsUrl", "status"].includes(field) &&
            (field !== "lineup" || kind === "artist_added") &&
            evidence.some(
              (e) =>
                e.field === field &&
                e.sourceUrl === PROVINSSI_HOME &&
                same(
                  e.observedValue,
                  (result.candidate as unknown as Record<string, unknown>)[field],
                ),
            )),
      ) &&
      ["startDate", "endDate", "city", "lineup", "ticketsUrl", "status"].every((field) =>
        same(
          (stored as unknown as Record<string, unknown>)[field],
          (result.candidate as unknown as Record<string, unknown>)[field],
        ),
      );
    const verifiedStockOnly =
      candidateSlug === "provinssi" &&
      requestedUrl === PROVINSSI_HOME &&
      result.sourceUrl === PROVINSSI_HOME &&
      provinssiStockDatesMatch &&
      observed.ticketSupplement &&
      stored.ticketSupplement &&
      result.changes.length > 0 &&
      result.changes.every((c) => ["ticketStatus", "ticketsUrl"].includes(c.field)) &&
      [observed, stored].every(
        (c) =>
          c.artistListMode === "additive" &&
          c.lineupScope === "announcement" &&
          c.headliners === undefined &&
          c.status === "partial",
      ) &&
      ["startDate", "endDate", "city", "lineup", "status"].every(
        (field) =>
          same(
            (stored as unknown as Record<string, unknown>)[field],
            (observed as unknown as Record<string, unknown>)[field],
          ) &&
          observed.evidence.some((e) => e.field === field && e.sourceUrl === PROVINSSI_HOME) &&
          evidence.some(
            (e) =>
              e.field === field &&
              e.sourceUrl === PROVINSSI_HOME &&
              same(e.observedValue, (observed as unknown as Record<string, unknown>)[field]),
          ),
      );
    if (!verifiedAnnouncement && !verifiedStockOnly)
      throw new Error(
        "Provinssi publication requires matching persisted official addition evidence",
      );
    return {
      deferPlaylistRefreshFor: verifiedAnnouncement ? "Provinssi" : undefined,
      markPartial:
        verifiedAnnouncement && result.changes.some((change) => change.kind === "artist_added"),
    };
  },
};

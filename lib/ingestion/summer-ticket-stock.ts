import {
  EBILET_ORIGIN,
  ebiletRoutes,
  fetchEbiletStock,
  readEbiletDates,
  reduceEbiletEvent,
  type EbiletScope,
} from "./providers/ebilet.ts";
import type { FestivalCandidate, FestivalSource } from "./types.ts";
import type { TicketObservation, TicketPublicationPolicy } from "./ticket-supplements.ts";

const edition = 2027;
const eventName = `Summer Punch Festival ${edition} - Karnet 3 dniowy`;
export const SUMMER_ORIGIN = EBILET_ORIGIN;
export const SUMMER_EVENT = "602356450160803841";
export const summerProvider: EbiletScope = {
  provider: "ebilet",
  eventId: SUMMER_EVENT,
  eventName,
  editionYear: edition,
  durationDays: 3,
  zoneId: 140247054,
  rateId: 140247050,
  distribution: "65537-65538-65538",
  sectorKey: "1:2:3",
  sectorIds: ["1", "3"],
};
export const {
  eventUrl: SUMMER_EVENT_API,
  tokenUrl: SUMMER_TOKEN,
  stockUrl: SUMMER_STOCK,
  sectorUrl: SUMMER_SECTOR_LIMIT,
  countsUrl: SUMMER_COUNTS,
  scope: SUMMER_SCOPE,
  limitRequest: SUMMER_LIMIT_REQUEST,
} = ebiletRoutes(summerProvider);
export const SUMMER_PURCHASE = "https://summerpunchfestival.pl/bilety";
export const SUMMER_DOCUMENTS = "summer-public-ordinary-stock-v1";

export const reduceSummerEvent = (data: unknown) => reduceEbiletEvent(data, summerProvider);
export function fetchSummerStock(fetchImpl: typeof fetch = fetch) {
  return fetchEbiletStock(summerProvider, fetchImpl, SUMMER_DOCUMENTS);
}
const summerStockDatePrefix = (startDate: string, endDate: string) =>
  `${eventName}; ${startDate}–${endDate}; ordinary KARNET 3 DNIOWY; `;

export function isSummerStockSource(source: FestivalSource): boolean {
  return (
    source.festivalSlug === "summer-punch" &&
    source.url === "https://summerpunchfestival.pl/" &&
    source.editionYear === edition &&
    source.strategies.includes("official_markup")
  );
}

export function observeSummerStock(
  body: string,
  primary?: Pick<FestivalCandidate, "startDate" | "endDate">,
): TicketObservation {
  const fail = (): TicketObservation => ({
    excerpt: "",
    warning:
      "Official summer-punch ticket source requires review: " +
      "current ordinary scoped public inventory incomplete or conflicting",
  });
  let d;
  try {
    d = JSON.parse(body);
  } catch {
    return fail();
  }
  const response = d?.event,
    e = response?.e,
    z = e?.pz?.[0],
    r = z?.tt?.[0],
    base = e?.tt?.[0],
    limits = d?.limits,
    sector = d?.sectorLimit,
    counts = d?.counts;
  const dates = readEbiletDates(e, summerProvider);
  if (
    d?.kind !== SUMMER_DOCUMENTS ||
    d.scope?.namespace !== SUMMER_SCOPE.namespace ||
    d.scope?.productId !== SUMMER_SCOPE.productId ||
    Object.keys(d.scope ?? {}).length !== 2 ||
    d.eventApi !== SUMMER_EVENT_API ||
    d.stockApi !== SUMMER_STOCK ||
    d.sectorApi !== SUMMER_SECTOR_LIMIT ||
    d.countsApi !== SUMMER_COUNTS ||
    !dates ||
    primary?.startDate !== dates.startDate ||
    primary.endDate !== dates.endDate ||
    response?.t !== 0 ||
    response.err !== null ||
    response.acte !== true ||
    response.wts !== 0 ||
    response.hb !== false ||
    response.reviewedDistribution !== true ||
    e?.id !== SUMMER_EVENT ||
    e.t !== eventName ||
    e.cu !== 95 ||
    e.hrs !== false ||
    e.hasAccessPools !== false ||
    e.tt?.length !== 1 ||
    base?.id !== summerProvider.rateId ||
    base.n !== "KARNET 3 DNIOWY" ||
    base.v !== 7 ||
    e.pz?.length !== 1 ||
    z?.id !== summerProvider.zoneId ||
    z.n !== "ROUND #1" ||
    z.tt?.length !== 1 ||
    r?.id !== summerProvider.rateId ||
    r.pid !== 19941643 ||
    r.n !== "KARNET 3 DNIOWY" ||
    r.v !== 7 ||
    r.sc !== 1 ||
    r.k !== 1 ||
    r.ida !== false ||
    r.ip !== false ||
    r.po !== 0 ||
    r.hl !== true ||
    r.gfpwsc !== null ||
    ![r.ga, r.pwsc, r.scv].every((v) => typeof v === "number" && Number.isFinite(v) && v > 0) ||
    Math.abs(r.ga + r.scv - r.pwsc) > 0.011 ||
    limits?.t !== 0 ||
    limits.err !== null ||
    limits.pzttl?.length !== 1 ||
    limits.pzttl[0].pzi !== summerProvider.zoneId ||
    !Number.isSafeInteger(limits.pzttl[0].ttl?.[String(summerProvider.rateId)]) ||
    limits.pzttl[0].ttl[String(summerProvider.rateId)] < 1 ||
    sector?.t !== 0 ||
    sector.err !== null ||
    sector.ilrfnns?.[SUMMER_EVENT] !== false ||
    counts?.t !== 0 ||
    counts.err !== null ||
    !Number.isSafeInteger(counts.sfc?.[SUMMER_EVENT]) ||
    counts.sfc[SUMMER_EVENT] < 1
  )
    return fail();
  // Positive regular stock and overall sector capacity, never VIP/child stock.
  // Do not infer low or global sold-out from one price pool or API order caps.
  return {
    status: "available",
    ticketsUrl: SUMMER_PURCHASE,
    excerpt:
      summerStockDatePrefix(dates.startDate, dates.endDate) +
      `namespace ${SUMMER_SCOPE.namespace}; product ${SUMMER_SCOPE.productId}; PLN ${r.pwsc}; ` +
      "public ordinary rate limit and ordinary sector capacity positive, sector limit not reached; " +
      "no ticket selected/reserved",
  };
}

export const summerStockPublication: TicketPublicationPolicy = {
  requiredFields: ["ticketStatus", "ticketsUrl"],
  validatePrimary({ result, requestedUrl, stored, evidence, edition }) {
    const observed = result.candidate;
    if (!observed.ticketSupplement) return { markPartial: false };

    const { startDate, endDate } = observed;
    const matchesCatalogueDates =
      typeof startDate === "string" &&
      typeof endDate === "string" &&
      (["startDate", "endDate"] as const).every((field) => {
        const date = observed[field];
        return (
          date === edition[field] &&
          date === stored[field] &&
          observed.evidence.some(
            (proof) => proof.field === field && proof.sourceUrl === requestedUrl,
          ) &&
          evidence.some(
            (proof) =>
              proof.field === field &&
              proof.sourceUrl === requestedUrl &&
              proof.observedValue === date,
          )
        );
      }) &&
      observed.evidence.some(
        (proof) =>
          proof.field === "ticketStatus" &&
          proof.sourceUrl === SUMMER_STOCK &&
          proof.excerpt?.startsWith(summerStockDatePrefix(startDate, endDate)),
      );
    if (!matchesCatalogueDates) {
      throw new Error("Summer Punch publication requires matching persisted stock dates");
    }
    return { markPartial: false };
  },
};

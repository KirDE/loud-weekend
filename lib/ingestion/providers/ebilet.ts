import { load } from "cheerio";
import { z } from "zod";

export const ebiletScope = z.strictObject({
  provider: z.literal("ebilet"),
  editionYear: z.int().min(2000).max(2100),
  eventId: z.string().regex(/^[1-9]\d{0,18}$/),
  eventName: z
    .string()
    .regex(/^[^\p{Cc}<>]{1,200}$/u)
    .refine((value) => value.trim() === value),
  durationDays: z.int().min(1).max(31),
  zoneId: z.int().positive(),
  rateId: z.int().positive(),
  distribution: z.string().regex(/^\d{1,10}-\d{1,10}-\d{1,10}$/),
  sectorKey: z.string().regex(/^\d{1,10}:\d{1,10}:\d{1,10}$/),
  sectorIds: z
    .array(z.string().regex(/^\d{1,10}$/))
    .min(1)
    .max(8)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type EbiletScope = z.infer<typeof ebiletScope>;

export const EBILET_ORIGIN = "https://sklep.ebilet.pl";
const api = EBILET_ORIGIN + "/api/event/";

export function ebiletRoutes(input: EbiletScope) {
  const { eventId, zoneId, rateId, sectorKey, sectorIds } = ebiletScope.parse(input);
  const query = new URLSearchParams({
    eid: eventId,
    sids: JSON.stringify({ [sectorKey]: sectorIds }),
    ec: "null",
    tid: "0",
  });
  return {
    eventUrl: api + "getevent/" + eventId,
    tokenUrl: EBILET_ORIGIN + "/home/token",
    stockUrl: api + "getpricezonestickettypeslimit",
    sectorUrl: api + "getislimitreachedfornotnumberedsectors?eid=" + eventId,
    countsUrl: api + "getsectorfreeseatscount?" + query,
    scope: { namespace: eventId, productId: zoneId + ":" + rateId },
    limitRequest: { ei: eventId, pztt: [{ pzi: zoneId, tt: [rateId] }] },
  };
}

const localTimestamp = z.iso.datetime({ local: true }).refine((value) => !value.endsWith("Z"));
const eventClock = z.object({
  sd: localTimestamp,
  ed: localTimestamp,
  ssd: localTimestamp,
  sed: localTimestamp,
});
const warsaw = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Warsaw",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
export function readEbiletDates(
  event: unknown,
  { editionYear: edition, durationDays }: EbiletScope,
) {
  const clock = eventClock.safeParse(event);
  if (!clock.success) return;
  const { sd, ed, ssd, sed } = clock.data;
  const startDate = sd.slice(0, 10),
    endDate = ed.slice(0, 10);
  const now = warsaw.format(new Date()).replace(" ", "T");
  if (
    !startDate.startsWith(`${edition}-`) ||
    !endDate.startsWith(`${edition}-`) ||
    Date.parse(endDate) - Date.parse(startDate) !== (durationDays - 1) * 86_400_000 ||
    ssd > now ||
    sed <= now ||
    ed < sed
  )
    return;
  return { startDate, endDate };
}
function pick(value: any, fields: string[]) {
  const result: Record<string, unknown> = {};
  for (const key of fields) {
    const item = value?.[key];
    if (item === undefined) continue;
    if (item !== null && typeof item === "object")
      throw new Error("Expected a scalar public inventory field");
    result[key] = item;
  }
  return result;
}
const business = (value: any) => ({
  t: value?.t === 0 ? 0 : 1,
  err: value?.err === null ? null : "public source error",
});

const rateFields = [
  "id",
  "pid",
  "n",
  "sc",
  "k",
  "v",
  "na",
  "ga",
  "pwsc",
  "scv",
  "hl",
  "po",
  "ldmp",
  "ip",
  "gfpwsc",
  "ida",
];
/** Discard anonymous session/CSRF, organizer/customer/legal and unrelated rate
 * data before normalized evidence. IDs arrive as strings: never coerce 64-bit IDs. */
export function reduceEbiletEvent(data: any, { rateId, zoneId, distribution }: EbiletScope) {
  const event = data?.e;
  const rates = Array.isArray(event?.tt) ? event.tt.filter((r: any) => r?.id === rateId) : [];
  const zones = Array.isArray(event?.pz) ? event.pz.filter((z: any) => z?.id === zoneId) : [];
  return {
    ...business(data),
    ...pick(data, ["acte", "wts", "hb"]),
    reviewedDistribution: data?.dk === distribution,
    e: {
      ...pick(event, ["id", "t", "sd", "ed", "ssd", "sed", "cu", "hrs"]),
      tt: rates.map((r: any) => pick(r, rateFields)),
      pz: zones.map((z: any) => ({
        ...pick(z, ["id", "n"]),
        tt: Array.isArray(z.tt)
          ? z.tt.filter((r: any) => r?.id === rateId).map((r: any) => pick(r, rateFields))
          : [],
      })),
      // Only emptiness matters; never retain private/opaque access-pool records.
      hasAccessPools: !Array.isArray(event?.ap) || event.ap.length !== 0,
    },
  };
}
async function bounded(response: Response, max = 2_000_000) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("eBilet public stock body missing");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) throw new Error("eBilet public stock body exceeds limit");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString("utf8");
}
/** Anonymous CSRF pair is obtained and forwarded exactly as the public client
 * does. Read-only metadata POST has IDs only, never quantity/customer/cart data.
 * No browser dependency, auth/header reuse, signing, redirects or POST retry. */
export async function fetchEbiletStock(
  input: EbiletScope,
  fetchImpl: typeof fetch,
  kind = "ebilet-public-ordinary-stock-v1",
): Promise<{ html: string; attempts: number }> {
  const pin = ebiletScope.parse(input);
  const { eventId, eventName, rateId, zoneId, distribution } = pin;
  const { eventUrl, stockUrl, tokenUrl, sectorUrl, countsUrl, scope, limitRequest } =
    ebiletRoutes(pin);
  let attempts = 0;
  const cookies = new Map<string, string>();
  const base = {
    accept: "application/json",
    "user-agent": "LoudWeekendBot/1.1 (+https://loudweekend.eu/; public festival-data monitor)",
  };
  const request = async (url: string, init: RequestInit = {}) => {
    attempts++;
    const response = await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: { ...base, ...init.headers },
    });
    if (!response.ok || (response.url && response.url !== url))
      throw new Error("eBilet public metadata HTTP or source identity failed");
    const type = response.headers.get("content-type") ?? "";
    if (!(url === tokenUrl ? /^text\/html\b/i : /^application\/json\b/i).test(type))
      throw new Error("eBilet public metadata media type changed");
    if (url === tokenUrl) {
      for (const set of response.headers.getSetCookie()) {
        const pair = set.split(";", 1)[0],
          i = pair.indexOf("="),
          name = pair.slice(0, i);
        if (name === "wdctx" || /^\.AspNetCore\.Antiforgery\.[A-Za-z0-9_-]+$/.test(name)) {
          const value = pair.slice(i + 1);
          if (i < 1 || !value || value.length > 8000 || /[\r\n;]/.test(value))
            throw new Error("eBilet public CSRF cookie invalid");
          cookies.set(name, value);
        }
      }
    }
    return bounded(response, url === tokenUrl ? 10000 : 2_000_000);
  };
  try {
    const metadata = JSON.parse(await request(eventUrl));
    if (
      metadata?.t !== 0 ||
      metadata.err !== null ||
      metadata.acte !== true ||
      metadata.wts !== 0 ||
      metadata.hb !== false ||
      metadata.dk !== distribution ||
      metadata.e?.id !== eventId ||
      metadata.e.t !== eventName ||
      !readEbiletDates(metadata.e, pin)
    )
      throw new Error("eBilet public event identity or open-sale contract changed");
    const tokenHtml = await request(tokenUrl, { headers: { accept: "text/html" } }),
      $ = load(tokenHtml),
      inputs = $("input[name='__RequestVerificationToken']");
    const token = inputs.attr("value");
    if (
      inputs.length !== 1 ||
      !token ||
      token.length > 8000 ||
      /[\r\n]/.test(token) ||
      !cookies.has("wdctx") ||
      [...cookies.keys()].filter((k) => k.startsWith(".AspNetCore.Antiforgery.")).length !== 1
    )
      throw new Error("eBilet anonymous public CSRF schema changed");
    const limits = JSON.parse(
      await request(stockUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-xsrf-token": token,
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
        },
        body: JSON.stringify(limitRequest),
      }),
    );
    const sectorLimit = JSON.parse(await request(sectorUrl)),
      counts = JSON.parse(await request(countsUrl));
    const scopedLimits = Array.isArray(limits?.pzttl)
      ? limits.pzttl
          .filter((z: any) => z?.pzi === zoneId)
          .map((z: any) => ({ pzi: z.pzi, ttl: pick(z.ttl, [String(rateId)]) }))
      : [];
    return {
      attempts,
      html: JSON.stringify({
        kind,
        scope,
        eventApi: eventUrl,
        stockApi: stockUrl,
        sectorApi: sectorUrl,
        countsApi: countsUrl,
        event: reduceEbiletEvent(metadata, pin),
        limits: { ...business(limits), pzttl: scopedLimits },
        sectorLimit: {
          ...business(sectorLimit),
          ilrfnns: pick(sectorLimit.ilrfnns, [eventId]),
        },
        counts: { ...business(counts), sfc: pick(counts.sfc, [eventId]) },
      }),
    };
  } catch {
    throw Object.assign(
      new Error(
        "eBilet public ordinary inventory acquisition failed; no cart/reservation attempted",
      ),
      { attempts },
    );
  }
}

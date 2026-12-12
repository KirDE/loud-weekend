import { z } from "zod";

export const PAYLOGIC_API = "https://shopping-api.paylogic.com";
const id = z.string().regex(/^[a-f0-9]{32}$/u);
const sale = { provider: z.literal("paylogic"), saleId: id };
const event = z.strictObject({
  ...sale,
  by: z.literal("event"),
  eventId: id,
  eventName: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[^\p{C}<>]+$/u)
    .refine((s) => s.trim() === s && !s.includes("://")),
  productId: id,
  categoryId: id,
  subcategoryId: id,
});
export const paylogicConfig = z.discriminatedUnion("by", [
  event,
  z.strictObject({ ...sale, by: z.literal("sale") }),
]);
type EventConfig = z.infer<typeof event>;
export type PaylogicConfig = z.infer<typeof paylogicConfig>;

export function paylogicScope(config: EventConfig): { namespace: string; productId: string };
export function paylogicScope(config: PaylogicConfig): { namespace: string; productId?: string };
export function paylogicScope(input: PaylogicConfig) {
  const config = paylogicConfig.parse(input);
  return config.by === "event"
    ? { namespace: config.saleId, productId: config.productId }
    : { namespace: config.saleId };
}

/** Neither request accepts a URL or transport options from a recipe. */
export function paylogicRoutes(input: PaylogicConfig) {
  const config = paylogicConfig.parse(input);
  const saleUrl = PAYLOGIC_API + "/sales/" + config.saleId;
  const query =
    config.by === "event"
      ? new URLSearchParams({ event: PAYLOGIC_API + "/events/" + config.eventId })
      : new URLSearchParams({ sale: saleUrl });
  return { saleUrl, stockUrl: PAYLOGIC_API + "/storefront?" + query };
}

const timestamp = z.iso.datetime({ offset: true });
export const paylogicPeriod = (a: unknown, b: unknown) =>
  typeof a === "string" &&
  typeof b === "string" &&
  timestamp.safeParse(a).success &&
  timestamp.safeParse(b).success &&
  Date.parse(a) <= Date.now() &&
  Date.parse(b) > Date.now();

/** Retain public scalar fields only. An unsupported restriction never becomes an empty list. */
const scalar = (value: unknown) =>
  value === null ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && value.length <= 512 && !/[\p{C}<>]/u.test(value))
    ? value
    : undefined;
const empty = (value: unknown): [] | undefined =>
  Array.isArray(value) && value.length === 0 ? [] : undefined;
const pick = (data: any, keys: string[]) =>
  Object.fromEntries(keys.map((key) => [key, scalar(data?.[key])]));
const title = (data: any) => pick(data, ["en", "fi"]);
const money = (data: any) => pick(data, ["amount", "currency"]);
const link = (v: unknown, kind: "products" | "events") => {
  if (typeof v !== "string") return;
  const prefix = PAYLOGIC_API + "/" + kind + "/";
  return v.startsWith(prefix) && id.safeParse(v.slice(prefix.length)).success ? v : undefined;
};

function eventItem(item: any) {
  const breakdown = item.price_breakdown;
  return {
    ...pick(item, [
      "product",
      "min_quantity",
      "max_quantity",
      "is_sold_out",
      "available_in_secondary_sale",
    ]),
    combo: empty(item.combo),
    sections: empty(item.sections),
    unit_price: money(item.unit_price),
    total: money(item.total),
    price_breakdown: {
      unit_price_including_service_costs: money(breakdown?.unit_price_including_service_costs),
      unit_price_excluding_service_costs: money(breakdown?.unit_price_excluding_service_costs),
      unit_price_service_costs: money(breakdown?.unit_price_service_costs),
    },
  };
}

function eventStock(config: EventConfig, sale: any, store: any) {
  const { saleUrl, stockUrl } = paylogicRoutes(config);
  const productUrl = PAYLOGIC_API + "/products/" + config.productId;
  const expectedSelf = PAYLOGIC_API + "/storefront?sale=" + saleUrl;
  const self = store?._links?.self?.href;
  // Keep duplicates visible to the verifier, even when only one row says available.
  const selected = (rows: any, uid: string) =>
    Array.isArray(rows) ? rows.filter((row) => row?.uid === uid) : [];
  const products = selected(store?._embedded?.["shop:product"], config.productId);
  const categories = selected(store?.categories, config.categoryId).map((parent) => ({
    uid: parent.uid,
    name: title(parent.name),
    categories: selected(parent.categories, config.subcategoryId).map((category) => ({
      uid: category.uid,
      name: title(category.name),
      items: Array.isArray(category.items)
        ? category.items.filter((item: any) => item?.product === productUrl).map(eventItem)
        : [],
    })),
  }));
  const e = store?._embedded?.["shop:event"];
  return {
    scope: paylogicScope(config),
    saleApi: saleUrl,
    stockApi: stockUrl,
    sale: pick(sale, [
      "uid",
      "event_uid",
      "state",
      "requires_approval",
      "queue_enabled",
      "start_date",
      "end_date",
    ]),
    store: {
      is_sold_out: scalar(store?.is_sold_out),
      uses_vouchers: scalar(store?.uses_vouchers),
      self:
        self === expectedSelf ||
        self === PAYLOGIC_API + "/storefront?" + new URLSearchParams({ sale: saleUrl })
          ? self
          : undefined,
      event: {
        ...pick(e, ["uid", "event_start", "event_end", "sold_out"]),
        title: title(e?.title),
      },
      products: products.map((p) => ({
        ...pick(p, [
          "uid",
          "type",
          "sale_start",
          "sale_end",
          "min_per_order",
          "max_per_order",
          "separately_saleable",
          "personalization_required",
          "requires_membership",
          "provides_membership",
        ]),
        price: money(p.price),
        parents: p.parents === null ? null : undefined,
        combo: p.combo === null ? null : undefined,
        name: title(p.name),
        self: link(p._links?.self?.href, "products"),
        event: link(p._links?.["shop:event"]?.href, "events"),
      })),
      categories,
    },
  };
}

function saleStock(saleUrl: string, sale: any, storefront: any) {
  const event = sale?._embedded?.["shop:event"],
    shopEvent = storefront?._embedded?.["shop:event"];
  const ticketshop = shopEvent?._links?.["shop:ticketshop"]?.href;
  const products = storefront?._embedded?.["shop:product"];
  if (!Array.isArray(products) || products.length > 100 || !Array.isArray(storefront.categories))
    throw new Error("Paylogic storefront structure missing");
  const items: { product?: string; soldOut: unknown; max: unknown; combo?: [] }[] = [];
  const collect = (categories: Record<string, unknown>[], depth = 0) => {
    if (depth > 5 || categories.length > 100)
      throw new Error("Paylogic storefront categories unbounded");
    for (const category of categories) {
      if (Array.isArray(category.items))
        for (const item of category.items) {
          if (items.length >= 100) throw new Error("Paylogic storefront items unbounded");
          items.push({
            product: link(item.product, "products"),
            soldOut: scalar(item.is_sold_out),
            max: scalar(item.max_quantity),
            combo: empty(item.combo),
          });
        }
      if (Array.isArray(category.categories)) collect(category.categories, depth + 1);
    }
  };
  collect(storefront.categories);
  return {
    saleUrl,
    saleState: scalar(sale.state),
    saleStart: scalar(sale.start_date),
    saleEnd: scalar(sale.end_date),
    eventUrl: link(event?._links?.self?.href, "events"),
    eventTitle: scalar(event?.title?.en),
    shopEventUrl: link(shopEvent?._links?.self?.href, "events"),
    shopEventTitle: scalar(shopEvent?.title?.en),
    eventShopUrl:
      typeof ticketshop === "string" && /^https:\/\/[a-z0-9.-]+\/[a-f0-9]{32}$/u.test(ticketshop)
        ? ticketshop
        : undefined,
    city: scalar(shopEvent?.location?.city),
    generated: scalar(storefront.generated_on),
    soldOut: scalar(storefront.is_sold_out),
    items,
    products: products.map((p) => ({
      url: link(p._links?.self?.href, "products"),
      eventUrl: link(p._links?.["shop:event"]?.href, "events"),
      name: scalar(p.name?.en),
      type: scalar(p.type),
      separate: scalar(p.separately_saleable),
      membership: scalar(p.requires_membership),
      start: scalar(p.sale_start),
      end: scalar(p.sale_end),
    })),
  };
}

export function reducePaylogic(input: PaylogicConfig, sale: any, store: any) {
  const config = paylogicConfig.parse(input);
  if (sale?.uid !== config.saleId || (config.by === "event" && sale.event_uid !== config.eventId))
    throw new Error("Paylogic sale identity changed");
  if (config.by === "event") return eventStock(config, sale, store);
  const { saleUrl } = paylogicRoutes(config);
  if (sale?._links?.self?.href !== saleUrl) throw new Error("Paylogic sale identity changed");
  return saleStock(saleUrl, sale, store);
}

type ReadPublicJson = (url: string, headers?: Record<string, string>) => Promise<any>;

/** API-issued anonymous storefront token is forwarded unchanged only to the
 * reviewed GET, never sign-in, customer, order, cart, voucher or reservation. */
export async function readPaylogicStock(input: PaylogicConfig, get: ReadPublicJson) {
  const config = paylogicConfig.parse(input);
  const { saleUrl, stockUrl } = paylogicRoutes(config);
  const sale = await get(saleUrl);
  if (config.by === "event") {
    const event = sale?._embedded?.["shop:event"],
      token = sale?.jwt_token;
    if (
      sale?.uid !== config.saleId ||
      sale.event_uid !== config.eventId ||
      sale.state !== "Published" ||
      sale.requires_approval !== false ||
      sale.queue_enabled !== false ||
      event?.uid !== config.eventId ||
      event.title?.en !== config.eventName ||
      !paylogicPeriod(sale.start_date, sale.end_date) ||
      typeof token !== "string" ||
      token.length > 8000 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
    )
      throw new Error("Paylogic public current sale or anonymous read contract changed");
  } else if (
    sale?.uid !== config.saleId ||
    sale._links?.self?.href !== saleUrl ||
    typeof sale.jwt_token !== "string" ||
    !sale.jwt_token ||
    sale.jwt_token.length > 10000
  )
    throw new Error("Paylogic public sale identity missing");
  const store = await get(stockUrl, { authorization: "Bearer " + sale.jwt_token });
  return reducePaylogic(config, sale, store);
}

export async function fetchPaylogicStock(
  input: PaylogicConfig,
  fetchOnce: typeof fetch,
): Promise<{ html: string; attempts: number }> {
  let attempts = 0;
  const config = paylogicConfig.parse(input);
  const get = async (url: string, headers?: Record<string, string>) => {
    attempts++;
    const response = await fetchOnce(url, {
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers: {
        accept: "application/hal+json",
        "user-agent": "LoudWeekendBot/1.1 (+https://loudweekend.eu/; public festival-data monitor)",
        ...headers,
      },
    });
    if (
      !response.ok ||
      (response.url && response.url !== url) ||
      !/^application\/(?:hal\+)?json\b/i.test(response.headers.get("content-type") ?? "")
    )
      throw new Error("Paylogic public metadata acquisition failed");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Paylogic public body missing");
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const p = await reader.read();
        if (p.done) break;
        bytes += p.value.byteLength;
        if (bytes > (config.by === "event" ? 2_000_000 : 1_000_000))
          throw new Error("Paylogic public body exceeds limit");
        chunks.push(p.value);
      }
    } finally {
      await reader.cancel();
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  };
  try {
    const reduced = await readPaylogicStock(config, get);
    return { html: JSON.stringify(reduced), attempts };
  } catch {
    throw Object.assign(new Error("Paylogic public inventory acquisition failed"), { attempts });
  }
}

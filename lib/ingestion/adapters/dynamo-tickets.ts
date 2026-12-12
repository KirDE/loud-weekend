import { PAYLOGIC_API as api, readPaylogicStock } from "../providers/paylogic.ts";
// Official ticket announcements alone are not current inventory. Read only the
// browser shop's public sale/storefront GETs; no basket, order or provider writes.
const origin = "https://dynamo-metalfest.nl";

const bundleId = "festival-radar-dynamo-tickets";
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
const attr = (tag: string, name: string) =>
  tag.match(new RegExp(`\\b${name}=["']([^"']+)["']`, "i"))?.[1];
const widget = (html: string) =>
  html.match(
    new RegExp(
      "<div\\b[^>]*data-widget_type=[\"']theme-post-content\\.default[" +
        "\"'][^>]*>\\s*<div class=[\"']elementor-widget-container[\"']>([" +
        "\\s\\S]*?)<\\/div>\\s*<\\/div>",
      "i",
    ),
  )?.[1] ?? "";
type Product = {
  url: string;
  eventUrl: string;
  name: string;
  type: string;
  separate: boolean;
  membership: boolean;
  start: string;
  end: string;
};
type Item = { product: string; soldOut: boolean; max: number | null; combo: unknown[] };
type TicketDocument = {
  url: string;
  body: string;
  shopUrl: string;
  saleUrl: string;
  saleState: string;
  saleStart: string;
  saleEnd: string;
  eventUrl: string;
  eventTitle: string;
  shopEventUrl: string;
  shopEventTitle: string;
  eventShopUrl: string;
  city: string;
  generated: string;
  soldOut: boolean;
  products: Product[];
  items: Item[];
};
function shopLink(body: string): string | undefined {
  return [...body.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
    .filter((m) => /GET YOUR TICKETS NOW!?/i.test(text(m[1])))
    .map((m) => attr(m[0], "href"))
    .find((u) => /^https:\/\/tickets\.dynamo-metalfest\.nl\/[a-f0-9]{32}$/.test(u ?? ""));
}
export async function discoverDynamoTickets(
  html: string,
  fetchPage: (url: string, headers?: Record<string, string>) => Promise<Response>,
): Promise<string> {
  const load = async (url: string, headers?: Record<string, string>) => {
    const r = await fetchPage(url, headers);
    if (!r.ok)
      throw Object.assign(new Error(`Dynamo ticket source HTTP ${r.status}`), { status: r.status });
    if (r.url && r.url !== url) throw new Error("Dynamo ticket source redirected");
    const body = await r.text();
    if (body.length > 1_000_000) throw new Error("Dynamo ticket document unbounded");
    return body;
  };
  const news = await load(origin + "/nieuws/");
  if (!/<h1\b[^>]*>\s*NIEUWS\s*<\/h1>/i.test(news)) throw new Error("Dynamo news heading missing");
  const urls = [
    ...new Set(
      [...news.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
        .filter(
          (m) => /tickets?\b/i.test(text(m[2])) && !/merch|parking|transport/i.test(text(m[2])),
        )
        .map((m) => m[1])
        .filter((u) => /^https:\/\/dynamo-metalfest\.nl\/[a-z0-9-]+\/$/.test(u)),
    ),
  ].slice(0, 4);
  const documents = [];
  for (const url of urls) {
    const article = await load(url),
      body = widget(article);
    const canonical = attr(
      article.match(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>/i)?.[0] ?? "",
      "href",
    );
    if (canonical !== url || !/\b2027\b/.test(text(body))) continue;
    const shopUrl = shopLink(body);
    if (!shopUrl) continue;

    const stock = await readPaylogicStock(
      { provider: "paylogic", by: "sale", saleId: shopUrl.split("/").at(-1)! },
      async (target, headers) => {
        const payload = await load(target, headers);
        try {
          return JSON.parse(payload);
        } catch {
          throw new SyntaxError("Invalid public sale or storefront JSON");
        }
      },
    );
    documents.push({ url, body, shopUrl, ...stock });
  }
  return (
    html +
    `<script type="application/json" id="${bundleId}">${JSON.stringify(documents).replace(/</g, "\\u003c")}</script>`
  );
}
export function extractDynamoTickets(
  html: string,
  startDate: string,
  endDate: string,
  fetchedAt: string,
): { ticketsUrl?: string; ticketStatus?: "available"; ticketsExcerpt?: string; warning?: string } {
  const unverified = () => ({
    warning:
      "Dynamo current ordinary weekend inventory requires review; " +
      "no festival sellout inferred from closed, stale or restricted tiers",
  });
  try {
    const json = html.match(
      new RegExp(`<script type="application/json" id="${bundleId}">([\\s\\S]*?)<\\/script>`, "i"),
    )?.[1];
    // A legacy stored artist-only document made no live stock attempt. Active
    // fetches always append this envelope, even if discovery yielded no sale.
    if (json === undefined) return {};
    const docs: TicketDocument[] = JSON.parse(json);
    if (!Array.isArray(docs) || !docs.length || docs.length > 4) return unverified();
    for (const doc of docs) {
      const date = text(doc.body).match(
        /Three days of Dynamo Metalfest\. August (\d{1,2}), (\d{1,2}) & (\d{1,2}), (20\d{2})\./i,
      );
      if (
        !date ||
        `${date[4]}-08-${date[1].padStart(2, "0")}` !== startDate ||
        `${date[4]}-08-${date[3].padStart(2, "0")}` !== endDate ||
        Number(date[2]) !== Number(date[1]) + 1
      )
        continue;
      const now = Date.parse(doc.generated),
        observed = Date.parse(fetchedAt);
      if (
        !/^https:\/\/dynamo-metalfest\.nl\/[a-z0-9-]+\/$/.test(doc.url) ||
        shopLink(doc.body) !== doc.shopUrl ||
        doc.saleUrl !== api + "/sales/" + doc.shopUrl.split("/").at(-1) ||
        doc.eventTitle !== `Dynamo Metalfest ${date[4]}` ||
        doc.shopEventTitle !== doc.eventTitle ||
        !/^https:\/\/shopping-api\.paylogic\.com\/events\/[a-f0-9]{32}$/.test(doc.eventUrl) ||
        doc.shopEventUrl !== doc.eventUrl ||
        doc.eventShopUrl !== doc.shopUrl ||
        doc.city !== "Eindhoven" ||
        doc.saleState !== "Published" ||
        !Number.isFinite(now) ||
        !Number.isFinite(observed) ||
        Math.abs(observed - now) > 300_000 ||
        !(Date.parse(doc.saleStart) <= now && Date.parse(doc.saleEnd) > now) ||
        doc.soldOut !== false ||
        !Array.isArray(doc.products) ||
        !Array.isArray(doc.items)
      )
        continue;
      const available = doc.products.some(
        (p) =>
          p.eventUrl === doc.eventUrl &&
          /^https:\/\/shopping-api\.paylogic\.com\/products\/[a-f0-9]{32}$/.test(p.url) &&
          p.type === "entrance" &&
          /^(?:(?:EARLY BIRD|ADVANCE|REGULAR|INNER CIRCLE) )?WEEKEND TICKET$/.test(p.name) &&
          p.separate === true &&
          p.membership === false &&
          Date.parse(p.start) <= now &&
          Date.parse(p.end) > now &&
          doc.items.filter((i) => i.product === p.url).length === 1 &&
          doc.items.some(
            (i) =>
              i.product === p.url &&
              i.soldOut === false &&
              (i.max === null || (Number.isInteger(i.max) && i.max > 0)) &&
              Array.isArray(i.combo) &&
              !i.combo.length,
          ),
      );
      if (available)
        return {
          ticketsUrl: doc.url,
          ticketStatus: "available",
          ticketsExcerpt:
            "Official " +
            `${date[4]}` +
            " purchase announcement corroborated by current published sho" +
            "p and selectable adult weekend admission at " +
            `${doc.generated}` +
            "; closed loyalty/future tiers are not festival sellout. " +
            `${doc.shopUrl}`,
        };
    }
  } catch {
    return unverified();
  }
  return unverified();
}

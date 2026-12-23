import { readFileSync } from "node:fs";
import { weezeventRoutes } from "../../lib/ingestion/providers/weezevent.ts";

export const heavyProvider = {
  provider: "weezevent" as const,
  editionYear: 2027,
  eventId: 2166331,
  eventName: "HEAVY WEEK-END 2027",
  widget: "734dcd1a-6e7c-4465-b353-3bd5dcddd20b",
  category: "3-DAY PASS",
  subcategory: "STANDARD - SEATED / STANDING",
  rate: "3-DAY PASS - STANDARD - FREE SEATING/STANDING",
};
const { widgetUrl, stockUrl } = weezeventRoutes(heavyProvider);
export const HEAVY_STOCK = stockUrl;
export const HEAVY_PURCHASE = `https://widget.weezevent.com/ticket/${heavyProvider.widget}?locale=fr-fr`;
export const heavyStockHtml = readFileSync(
  new URL("../fixtures/ticket-status/heavy-ordinary-stock.html", import.meta.url),
  "utf8",
);
/** Synthetic test token: never a captured provider credential. */
export function heavyMetadata(claims: Record<string, unknown> = {}) {
  const data = JSON.parse(
    readFileSync(
      new URL("../fixtures/ticket-status/heavy-widget-public.json", import.meta.url),
      "utf8",
    ),
  );
  const now = Math.floor(Date.now() / 1000);
  const tokenClaims = {
    iat: now,
    nbf: now,
    exp: now + 300,
    iss: "synthetic-test-issuer",
    sub: "synthetic-test-render",
    rank: 1,
    access: true,
    event_id: heavyProvider.eventId,
    widget_key: heavyProvider.widget,
    widget_data: {},
    ...claims,
  };
  data.first_step.data.actions[0].args[0].parameters.token =
    Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url") +
    "." +
    Buffer.from(JSON.stringify(tokenClaims)).toString("base64url") +
    ".c3ludGhldGljLXRlc3Qtb25seQ";
  return data;
}
export function heavyStockResponse(url: string | URL | Request): Response | undefined {
  if (String(url) === widgetUrl) return Response.json(heavyMetadata());
  if (String(url) === stockUrl)
    return new Response(heavyStockHtml, { headers: { "content-type": "text/html" } });
}

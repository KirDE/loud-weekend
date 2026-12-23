import { readFileSync } from "node:fs";
import { paylogicRoutes } from "../../lib/ingestion/providers/paylogic.ts";
export const provinssiSale = JSON.parse(
  readFileSync(new URL("../fixtures/ticket-status/provinssi-sale.json", import.meta.url), "utf8"),
);
export const provinssiStore = JSON.parse(
  readFileSync(new URL("../fixtures/ticket-status/provinssi-store.json", import.meta.url), "utf8"),
);
export const provinssiProvider = {
  provider: "paylogic" as const,
  by: "event" as const,
  saleId: provinssiSale.uid,
  eventId: provinssiSale.event_uid,
  eventName: provinssiSale._embedded["shop:event"].title.en,
  productId: provinssiStore._embedded["shop:product"][0].uid,
  categoryId: provinssiStore.categories[0].uid,
  subcategoryId: provinssiStore.categories[0].categories[0].uid,
};
const { saleUrl, stockUrl } = paylogicRoutes(provinssiProvider);

export function provinssiStockResponse(url: string | URL | Request) {
  if (String(url) === saleUrl) return Response.json(provinssiSale);
  if (String(url) === stockUrl) return Response.json(provinssiStore);
}

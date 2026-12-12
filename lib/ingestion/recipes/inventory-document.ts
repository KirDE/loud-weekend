import { createHash } from "node:crypto";
import { z } from "zod";
import { publicPagePin } from "../public-page-route.mjs";
import { ebiletScope, ebiletRoutes } from "../providers/ebilet.ts";
import { paylogicConfig, paylogicRoutes, paylogicScope } from "../providers/paylogic.ts";
import { weezeventScope, weezeventRoutes } from "../providers/weezevent.ts";
import type { RecipeBinding } from "./schema.ts";

export const inventoryMediaType = "application/vnd.loudweekend.inventory+json";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const provider = z.union([paylogicConfig, ebiletScope, weezeventScope]);

export type PublicInventory = z.infer<typeof provider>;
type Operation = { url: string; method: "GET" | "POST" };
const read = (url: string): Operation => ({ url, method: "GET" });
const render = (url: string): Operation => ({ url, method: "POST" });

// Only public catalogue operations supported by an installed provider. No request
// parameters, HTTP methods or next URLs are supplied by the program or by discovery.
export function inventoryPlan(input: PublicInventory) {
  switch (input.provider) {
    case "paylogic": {
      const { saleUrl, stockUrl } = paylogicRoutes(input);
      return {
        url: saleUrl,
        operations: [read(saleUrl), read(stockUrl)],
        scope: input.by === "event" ? paylogicScope(input) : undefined,
      };
    }
    case "ebilet": {
      const { eventUrl, tokenUrl, stockUrl, sectorUrl, countsUrl, scope } = ebiletRoutes(input);
      return {
        url: stockUrl,
        scope,
        operations: [
          read(eventUrl),
          read(tokenUrl),
          render(stockUrl),
          read(sectorUrl),
          read(countsUrl),
        ],
      };
    }
    case "weezevent": {
      const { widgetUrl, stockUrl } = weezeventRoutes(input);
      return { url: stockUrl, operations: [read(widgetUrl), render(stockUrl)], scope: undefined };
    }
  }
}

export const inventoryPage = z
  .strictObject({
    url: z.string().refine(publicPagePin),
    format: z.literal("json"),
    inventory: z.strictObject({
      source: provider,
      purchaseUrl: z.string().refine(publicPagePin),
    }),
  })
  .refine(({ url, inventory }) => {
    const source = provider.safeParse(inventory.source);
    return source.success && url === inventoryPlan(source.data).url;
  });
export type InventoryPage = z.infer<typeof inventoryPage>;

export function inventoryRoute(sequence: RecipeBinding["pageSequence"]) {
  return sequence?.routes.find((route): route is InventoryPage => "inventory" in route);
}

// Seal the identities of the successful subrequests, never their headers or raw bodies.
export function inventoryReceipts(source: PublicInventory) {
  return inventoryPlan(source).operations.map(({ method, url }) => ({
    method,
    endpointSha256: digest(url),
    status: 200,
  }));
}

const document = z.strictObject({
  version: z.literal(1),
  provider: z.enum(["paylogic", "ebilet", "weezevent"]),
  requests: z
    .array(
      z.strictObject({
        method: z.enum(["GET", "POST"]),
        endpointSha256: z.hash("sha256"),
        status: z.literal(200),
      }),
    )
    .min(2)
    .max(5),
  data: z.record(z.string(), z.json()),
});

export function matchesInventoryDocument(route: InventoryPage, body: string) {
  try {
    const parsed = document.safeParse(JSON.parse(body));
    return (
      parsed.success &&
      parsed.data.provider === route.inventory.source.provider &&
      JSON.stringify(parsed.data.requests) ===
        JSON.stringify(inventoryReceipts(route.inventory.source)) &&
      Object.keys(parsed.data.data).length > 0
    );
  } catch {
    return false;
  }
}

import { readFileSync } from "node:fs";
import { ebiletRoutes } from "../../lib/ingestion/providers/ebilet.ts";

export const summerProvider = {
  provider: "ebilet" as const,
  eventId: "602356450160803841",
  eventName: "Summer Punch Festival 2027 - Karnet 3 dniowy",
  editionYear: 2027,
  durationDays: 3,
  zoneId: 140247054,
  rateId: 140247050,
  distribution: "65537-65538-65538",
  sectorKey: "1:2:3",
  sectorIds: ["1", "3"],
};
const { eventUrl, tokenUrl, stockUrl, sectorUrl, countsUrl } = ebiletRoutes(summerProvider);
export const summerEvent = JSON.parse(
  readFileSync(
    new URL("../fixtures/ticket-status/summer-public-event.json", import.meta.url),
    "utf8",
  ),
);
export const summerLimits = {
  t: 0,
  err: null,
  pzttl: [{ pzi: 140247054, ttl: { "140247050": 1824 } }],
};
export const summerSectorLimit = { t: 0, err: null, ilrfnns: { [summerProvider.eventId]: false } };
export const summerCounts = { t: 0, err: null, sfc: { [summerProvider.eventId]: 2048 } };
/** All tokens/cookies below synthetic, never captured anonymous provider data. */
export function summerStockResponse(url: string | URL | Request): Response | undefined {
  if (String(url) === eventUrl) return Response.json(summerEvent);
  if (String(url) === tokenUrl) {
    const r = new Response(
      '<input name="__RequestVerificationToken" type="hidden" value="synthetic-public-token-only">',
      { headers: { "content-type": "text/html" } },
    );
    r.headers.append(
      "set-cookie",
      ".AspNetCore.Antiforgery.Test=synthetic-csrf-cookie; Secure; HttpOnly; Path=/",
    );
    r.headers.append("set-cookie", "wdctx=synthetic-public-cookie; Secure; Path=/");
    return r;
  }
  if (String(url) === stockUrl) return Response.json(summerLimits);
  if (String(url) === sectorUrl) return Response.json(summerSectorLimit);
  if (String(url) === countsUrl) return Response.json(summerCounts);
}

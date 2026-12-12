import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ebiletRoutes, ebiletScope, fetchEbiletStock } from "../lib/ingestion/providers/ebilet.ts";
import {
  weezeventRoutes,
  weezeventScope,
  fetchWeezeventStock,
} from "../lib/ingestion/providers/weezevent.ts";
import {
  summerProvider,
  fetchSummerStock,
  SUMMER_DOCUMENTS,
  SUMMER_STOCK,
} from "../lib/ingestion/summer-ticket-stock.ts";
import {
  heavyProvider,
  fetchHeavyStockDocument,
  HEAVY_STOCK_DOCUMENTS,
  HEAVY_STOCK,
} from "../lib/ingestion/heavy-ticket-stock.ts";
import { publicPagePin } from "../lib/ingestion/public-page-route.mjs";
import { summerEvent, summerStockResponse } from "./support/summer-stock-fixture.ts";
import { heavyStockHtml, heavyStockResponse } from "./support/heavy-stock-fixture.ts";

const digest = (source) => createHash("sha256").update(source).digest("hex");
const render = (request) => ({
  fetchWithRetry: request,
  fetchOnce: request,
  readText: (response) => response.text(),
});

test("reviewed inventory contracts preserve the public documents and operation order", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-22T14:08:00Z") });
  const calls = [];
  const read = async (url) => {
    calls.push(url);
    return summerStockResponse(url) ?? heavyStockResponse(url) ?? assert.fail("unexpected read");
  };
  const e = ebiletRoutes(summerProvider);
  const w = weezeventRoutes(heavyProvider);
  assert.equal(e.stockUrl, SUMMER_STOCK);
  assert.equal(w.stockUrl, HEAVY_STOCK);
  assert(publicPagePin(e.stockUrl) && publicPagePin(w.stockUrl));
  const { html: event, attempts } = await fetchEbiletStock(summerProvider, read);
  assert.equal(attempts, 5);
  assert.deepEqual(calls.splice(0), [e.eventUrl, e.tokenUrl, e.stockUrl, e.sectorUrl, e.countsUrl]);
  const { html: widget } = await fetchWeezeventStock(heavyProvider, render(read));
  assert.deepEqual(calls, [w.widgetUrl, w.stockUrl]);
  assert.doesNotMatch(event + widget, /synthetic|csrf|cookie|<input|<form|widget_data/i);
  const summer = await fetchSummerStock(read);
  const heavy = await fetchHeavyStockDocument(render(read));
  assert.equal(
    digest(summer.html),
    "9c9fbd54509da3e59932a29c898e77dab4cd6bbf3b1c526382dcb5e2a79e9453",
  );
  assert.equal(
    digest(heavy.html),
    "b1eeed58584c912249e9fc9864b180f4d89539fa56a209e9575184525b9f4abb",
  );
  assert.equal(JSON.parse(event).kind, "ebilet-public-ordinary-stock-v1");
  assert.equal(JSON.parse(widget).kind, "weezevent-public-initial-render-v1");
  assert.equal(JSON.stringify({ ...JSON.parse(event), kind: SUMMER_DOCUMENTS }), summer.html);
  assert.equal(JSON.stringify({ ...JSON.parse(widget), kind: HEAVY_STOCK_DOCUMENTS }), heavy.html);
});

test("the public binding accepts only typed product coordinates and refuses network overrides", async () => {
  let requests = 0;
  const never = async () => {
    requests++;
    throw new Error("unexpected request");
  };
  const extras = [
    { headers: {} },
    { url: "https://example.test/" },
    { method: "POST" },
    { quantity: 1 },
    { eventName: "" },
    { editionYear: 99 },
  ];
  for (const change of [
    ...extras,
    { eventId: 123 },
    { eventId: "123?event=2" },
    { zoneId: -1 },
    { rateId: Number.MAX_SAFE_INTEGER + 1 },
    { distribution: "foreign" },
    { durationDays: 0 },
    { sectorKey: "1:2:3&x=3" },
    { sectorIds: ["1", "1"] },
  ]) {
    const scope = { ...summerProvider, ...change };
    assert(!ebiletScope.safeParse(scope).success);
    await assert.rejects(fetchEbiletStock(scope, never));
  }
  for (const change of [
    ...extras,
    { widget: "not-a-widget" },
    { eventId: "123" },
    { category: " " },
    { rate: "<div>1</div>" },
  ]) {
    const scope = { ...heavyProvider, ...change };
    assert(!weezeventScope.safeParse(scope).success);
    await assert.rejects(fetchWeezeventStock(scope, render(never)));
  }
  assert.equal(requests, 0);
});

test("unexpected private subtrees never enter a public inventory document", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-22T14:08:00Z") });
  const { eventUrl } = ebiletRoutes(summerProvider);
  const event = structuredClone(summerEvent);
  event.e.tt[0].n = { customer: "synthetic-private" };
  await assert.rejects(
    fetchEbiletStock(summerProvider, async (url) =>
      url === eventUrl ? Response.json(event) : summerStockResponse(url),
    ),
    /inventory acquisition failed/,
  );
  const html = heavyStockHtml.replace(
    "<select ",
    "<!--synthetic-private--><textarea>synthetic-private</textarea><select ",
  );
  const widget = await fetchWeezeventStock(
    heavyProvider,
    render(async (url) =>
      url === HEAVY_STOCK
        ? new Response(html, { headers: { "content-type": "text/html" } })
        : heavyStockResponse(url),
    ),
  );
  assert.doesNotMatch(widget.html, /synthetic-private/);
});

test("separate inventory pins change product scope without carrying another event's identifiers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-22T14:08:00Z") });
  const input = {
    ...summerProvider,
    eventId: "900719925474099311",
    eventName: "Example pass",
    zoneId: 32,
    rateId: 56,
  };
  const routes = ebiletRoutes(input);
  assert.deepEqual(routes.scope, { namespace: input.eventId, productId: "32:56" });
  assert.deepEqual(routes.limitRequest, { ei: input.eventId, pztt: [{ pzi: 32, tt: [56] }] });
  for (const url of [routes.eventUrl, routes.sectorUrl, routes.countsUrl]) {
    assert(url.includes(input.eventId));
    assert(!url.includes(summerProvider.eventId));
  }
  let calls = 0;
  await assert.rejects(
    fetchEbiletStock(input, async () => {
      calls++;
      return Response.json(summerEvent);
    }),
  );
  assert.equal(calls, 1);
  const other = { ...heavyProvider, widget: "ee187faa-a216-4eb6-8831-cd145d850871", eventId: 77 };
  const { widgetUrl, stockUrl } = weezeventRoutes(other);
  assert(widgetUrl.endsWith(other.widget));
  assert.equal(new URL(stockUrl).searchParams.get("widget_key"), other.widget);
  assert.equal(new URL(stockUrl).searchParams.get("id_evenement"), "77");
  await assert.rejects(
    fetchWeezeventStock(
      other,
      render(async () => {
        calls++;
        return heavyStockResponse(weezeventRoutes(heavyProvider).widgetUrl);
      }),
    ),
  );
  assert.equal(calls, 2);
});

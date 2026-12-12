import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  observeProvinssiStock,
  PROVINSSI_SALE_API,
  PROVINSSI_STOCK,
  PROVINSSI_SCOPE,
  reduceProvinssiStock,
} from "../lib/ingestion/provinssi-ticket-stock.ts";
import { provinssiSale, provinssiStore } from "./support/provinssi-stock-fixture.ts";
import {
  fetchPaylogicStock,
  paylogicConfig,
  paylogicRoutes,
  paylogicScope,
  reducePaylogic,
} from "../lib/ingestion/providers/paylogic.ts";

const marker = "unexpected-private-metadata";

test("the public inventory drops nested fields from prices and nonempty restrictions", () => {
  const store = structuredClone(provinssiStore);
  store._embedded["shop:product"][0].price.metadata = marker;
  const item = store.categories[0].categories[0].items[0];
  item.unit_price.metadata = marker;
  item.price_breakdown.unit_price_service_costs.metadata = marker;
  item.combo = [{ metadata: marker }];
  const reduced = reduceProvinssiStock(provinssiSale, store);
  const html = JSON.stringify(reduced);
  assert(!html.includes(marker));
  assert.equal(
    observeProvinssiStock(html, { startDate: "2027-07-01", endDate: "2027-07-03" }).status,
    undefined,
  );
});

const event = {
  provider: "paylogic",
  by: "event",
  saleId: provinssiSale.uid,
  eventId: provinssiSale.event_uid,
  eventName: provinssiSale._embedded["shop:event"].title.en,
  productId: provinssiStore._embedded["shop:product"][0].uid,
  categoryId: provinssiStore.categories[0].uid,
  subcategoryId: provinssiStore.categories[0].categories[0].uid,
};
const sample = JSON.parse(
  readFileSync(
    new URL("./fixtures/official-markup/dynamo-live-sale-2027.json", import.meta.url),
    "utf8",
  ),
);
const sale = { provider: "paylogic", by: "sale", saleId: sample.sale.uid };
const origin = "https://shopping-api.paylogic.com";

test("only typed approved identifiers determine the public resources", async () => {
  const saleUrl = origin + "/sales/" + sample.sale.uid;
  assert.deepEqual(paylogicRoutes(sale), {
    saleUrl,
    stockUrl: origin + "/storefront?sale=" + encodeURIComponent(saleUrl),
  });
  assert.deepEqual(paylogicRoutes(event), {
    saleUrl: PROVINSSI_SALE_API,
    stockUrl: PROVINSSI_STOCK,
  });
  assert.deepEqual(paylogicScope(event), PROVINSSI_SCOPE);
  assert.deepEqual(paylogicScope(sale), { namespace: sale.saleId });
  let called = false;
  for (const invalid of [
    { ...sale, headers: {} },
    { ...sale, url: origin },
    { ...sale, method: "POST" },
    { ...sale, provider: "other" },
    { ...sale, saleId: "../other" },
    { ...event, productId: "other" },
    { ...event, categoryId: event.categoryId + "?extra" },
    { ...event, subcategoryId: event.subcategoryId.toUpperCase() },
    { ...event, eventId: origin },
    { ...event, eventName: " " },
    { ...event, eventName: origin },
    { ...event, eventName: "test\n" },
    { ...event, by: "sale" },
    { ...sale, by: "event" },
  ]) {
    assert.equal(paylogicConfig.safeParse(invalid).success, false);
    assert.throws(() => paylogicRoutes(invalid));
    await assert.rejects(
      fetchPaylogicStock(invalid, async () => {
        called = true;
      }),
    );
  }
  assert(!called);
});

function fixedTransport(config, saleBody, storeBody) {
  const calls = [];
  const { saleUrl, stockUrl } = paylogicRoutes(config);
  const read = async (url, init) => {
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.redirect, "error");
    assert.equal(url, [saleUrl, stockUrl][calls.length]);
    calls.push(url);
    return Response.json(url === saleUrl ? saleBody : storeBody);
  };
  return { read, calls };
}

test("event inventory enforces ordinary product scope, period and title", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-11-22T14:30:00Z"));
  const { read, calls } = fixedTransport(event, provinssiSale, provinssiStore);
  const { html, attempts } = await fetchPaylogicStock(event, read);
  assert.equal(attempts, 2);
  assert.equal(calls.length, 2);
  const { kind, ...old } = reduceProvinssiStock(provinssiSale, provinssiStore);
  assert(kind);
  assert.deepEqual(JSON.parse(html), old);
  const captured = JSON.parse(html);
  assert.equal(captured.store.products.length, 1);
  assert.equal(captured.store.categories[0].categories[0].items.length, 1);
  for (const wrong of [
    { ...event, eventName: "Another festival" },
    { ...event, eventId: "0".repeat(32) },
    { ...event, saleId: "0".repeat(32) },
  ]) {
    const transport = fixedTransport(wrong, provinssiSale, provinssiStore);
    await assert.rejects(fetchPaylogicStock(wrong, transport.read), { attempts: 1 });
    assert.equal(transport.calls.length, 1);
  }
  for (const changed of [
    { state: "Draft" },
    { requires_approval: true },
    { queue_enabled: true },
    { end_date: "2025-01-01T00:00:00Z" },
  ]) {
    const transport = fixedTransport(event, { ...provinssiSale, ...changed }, provinssiStore);
    await assert.rejects(fetchPaylogicStock(event, transport.read), { attempts: 1 });
    assert.equal(transport.calls.length, 1);
  }
});

test("sale inventory strips metadata, keeps all tier evidence and duplicate restrictions", async () => {
  const data = structuredClone(sample);
  data.sale.jwt_token = "anonymous-test-only";
  data.sale.metadata = marker;
  const items = data.storefront.categories[0].categories[0].items;
  const item = items[0];
  items.push({ ...item, combo: [{ metadata: marker }] });
  data.storefront._embedded["shop:product"][0].metadata = marker;
  data.storefront._embedded["shop:event"]._links["shop:ticketshop"].href += "?extra=" + marker;
  const { read, calls } = fixedTransport(sale, data.sale, data.storefront);
  const { html, attempts } = await fetchPaylogicStock(sale, read);
  assert.equal(attempts, 2);
  assert.equal(calls.length, 2);
  assert(!html.includes(marker));
  assert(!html.includes("anonymous-test-only"));
  assert(!html.includes("jwt_token"));
  assert(!html.includes("price"));
  const result = JSON.parse(html);
  assert.equal(result.kind, undefined);
  assert.equal(result.saleUrl, data.sale._links.self.href);
  assert.equal(result.eventShopUrl, undefined);
  assert.equal(result.products.length, data.storefront._embedded["shop:product"].length);
  assert.equal(result.generated, data.storefront.generated_on);
  const duplicates = result.items.filter((row) => row.product === item.product);
  assert.equal(duplicates.length, 2);
  assert.deepEqual(duplicates[0].combo, []);
  assert.equal(duplicates[1].combo, undefined);
});

test("foreign sale, unexpected response, malformed data or unbounded categories cannot become stock", async () => {
  const data = structuredClone(sample);
  data.sale.jwt_token = "anonymous-test-only";
  for (const changed of [{ uid: "0".repeat(32) }, { _links: { self: { href: origin } } }]) {
    const transport = fixedTransport(sale, { ...data.sale, ...changed }, data.storefront);
    await assert.rejects(fetchPaylogicStock(sale, transport.read), { attempts: 1 });
    assert.equal(transport.calls.length, 1);
  }
  for (const reject of [
    () => new Response("{}"),
    () => new Response("", { status: 404 }),
    () => new Response("not JSON", { headers: { "content-type": "application/json" } }),
    () => Object.defineProperty(Response.json({}), "url", { value: "https://other.example/" }),
    () => Response.json("x".repeat(1_000_001)),
    () => Response.json({ ...data.storefront, categories: Array(101).fill({}) }),
  ]) {
    const { read } = fixedTransport(sale, data.sale, data.storefront);
    await assert.rejects(
      fetchPaylogicStock(sale, async (url, init) =>
        url.includes("/sales/") ? read(url, init) : reject(),
      ),
      { attempts: 2 },
    );
  }
  const tree = Array.from({ length: 7 }).reduce((categories) => [{ categories }], []);
  assert.throws(
    () => reducePaylogic(sale, data.sale, { ...data.storefront, categories: tree }),
    /unbounded/,
  );
});

test("event evidence keeps duplicate category rows, rejects cross-sale links and never broadens limits", () => {
  const data = structuredClone(provinssiStore);
  const row = data.categories[0].categories[0].items[0];
  row.max_quantity = Number.POSITIVE_INFINITY;
  data.categories[0].categories.push(structuredClone(data.categories[0].categories[0]));
  data._links.self.href += "&unexpected=" + marker;
  const reduced = reducePaylogic(event, provinssiSale, data);
  assert.equal(reduced.store.categories[0].categories.length, 2);
  assert.equal(reduced.store.categories[0].categories[0].items[0].max_quantity, undefined);
  assert.equal(reduced.store.self, undefined);
  assert(!JSON.stringify(reduced).includes(marker));
  assert.throws(
    () => reducePaylogic({ ...event, saleId: "0".repeat(32) }, provinssiSale, data),
    /identity/,
  );
});

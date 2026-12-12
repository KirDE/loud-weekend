import assert from "node:assert/strict";
import test from "node:test";
import { heavyProvider } from "../lib/ingestion/heavy-ticket-stock.ts";
import { summerProvider } from "../lib/ingestion/summer-ticket-stock.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { acquireInventory } from "../lib/ingestion/recipes/inventory-acquisition.ts";
import {
  inventoryPlan,
  inventoryMediaType,
  inventoryReceipts,
  matchesInventoryDocument,
} from "../lib/ingestion/recipes/inventory-document.ts";
import { createNativeRecipeRequest } from "../lib/ingestion/recipes/native-transport.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import { proveProgramHtmlChainCaptures } from "../lib/ingestion/recipes/program-captures.ts";
import { recipeBinding } from "../lib/ingestion/recipes/schema.ts";
import { heavyStockResponse } from "./support/heavy-stock-fixture.ts";
import { summerStockResponse } from "./support/summer-stock-fixture.ts";
import {
  provinssiStockResponse,
  provinssiStore,
  provinssiSale,
} from "./support/provinssi-stock-fixture.ts";

const sale = {
  provider: "paylogic",
  by: "event",
  saleId: provinssiSale.uid,
  eventId: provinssiSale.event_uid,
  eventName: provinssiSale._embedded["shop:event"].title.en,
  productId: provinssiStore._embedded["shop:product"][0].uid,
  categoryId: provinssiStore.categories[0].uid,
  subcategoryId: provinssiStore.categories[0].categories[0].uid,
};
const origin = "https://official.example.test";
const endpoint = (source) => ({
  url: inventoryPlan(source).url,
  format: "json",
  inventory: { source, purchaseUrl: origin + "/tickets/" },
});
const entry = async (url) => {
  assert.equal(url, origin + "/");
  return new Response("<h1>Festival 2027</h1>", { headers: { "content-type": "text/html" } });
};
const make = (page, discovery) => ({
  version: 1,
  bindingId: "public",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  pageSequence: {
    maxPages: 3,
    routes: [page],
    discovery:
      discovery ??
      `function parse({documents:d}){
 return {next:d.length===1?[{parent:0,url:${JSON.stringify(page.url)}}]:[]};
 }`,
  },
});
const budget = () => createLocalRecipeOriginBudget(Date.now);

test("only fixed provider coordinates authorize a public projection, never a generic request", async () => {
  const route = endpoint(heavyProvider);
  const binding = recipeBinding.parse(make(route));
  for (const page of [
    { ...route, url: origin + "/wrong" },
    { ...route, format: "html" },
    { ...route, inventory: { ...route.inventory, source: { ...heavyProvider, widget: "" } } },
    { ...route, inventory: { ...route.inventory, method: "POST" } },
    { ...route, inventory: { ...route.inventory, purchaseUrl: "file:///example" } },
    endpoint({ ...heavyProvider, editionYear: 2028 }),
  ])
    assert(!recipeBinding.safeParse(make(page)).success);
  const scope = binding.pageSequence;
  assert(
    !recipeBinding.safeParse({
      ...binding,
      pageSequence: { ...scope, routes: [route, endpoint(sale)] },
    }).success,
  );
  const ordinary = await createProgramAcquirer(entry, budget())(binding);
  assert.deepEqual(ordinary.captures, []);
  const native = createNativeRecipeRequest(binding, async () => assert.fail("no resolution"));
  await assert.rejects(
    native(route.url, {
      signal: AbortSignal.timeout(2000),
      linkedHtmlParent: {
        format: "html",
        body: "<h1>2027</h1>",
        url: origin + "/",
        observedAt: new Date().toISOString(),
      },
    }),
    /not an ordinary/,
  );
  const skipped = make(route, "function parse(){return {next:[]}}");
  assert.deepEqual(
    (await createProgramAcquirer(entry, budget(), Date.now, async () => assert.fail())(skipped))
      .captures,
    [],
  );
});

test("each provider seals only the ordered public document and charges every operation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-22T14:08:00Z") });
  for (const [source, reply] of [
    [heavyProvider, heavyStockResponse],
    [summerProvider, summerStockResponse],
    [sale, provinssiStockResponse],
  ]) {
    const route = endpoint(source),
      binding = recipeBinding.parse(make(route));
    const claims = [],
      urls = [];
    const local = budget();
    const acquire = createProgramAcquirer(
      entry,
      async (origin) => {
        claims.push(origin);
        return local(origin);
      },
      Date.now,
      async (url) => {
        urls.push(url);
        return reply(url) ?? assert.fail("unknown request");
      },
    );
    const { captures, acquisition, failures } = await acquire(binding);
    assert.deepEqual(failures, [], source.provider);
    assert.deepEqual(
      urls,
      inventoryPlan(source).operations.map((op) => op.url),
    );
    assert.deepEqual(claims, [origin, ...urls.map((url) => new URL(url).origin)]);
    assert.equal(acquisition[1].contentType, inventoryMediaType);
    assert.equal(captures[1].url, route.url);
    assert.doesNotMatch(
      captures[1].body,
      /synthetic|csrf|cookie|jwt_token|<input|<form|widget_data/i,
    );
    const payload = JSON.parse(captures[1].body);
    assert.deepEqual(payload.requests, inventoryReceipts(source));
    assert(matchesInventoryDocument(route, captures[1].body));
    await proveProgramHtmlChainCaptures(binding, captures);
    for (const changed of [
      { requests: payload.requests.slice(1) },
      { requests: payload.requests.toReversed() },
      { provider: "other" },
      { data: {} },
      { version: 2 },
    ]) {
      const body = JSON.stringify({ ...payload, ...changed });
      assert(!matchesInventoryDocument(route, body));
    }
    const altered = { ...captures[1], body: JSON.stringify({ ...payload, requests: [] }) };
    await assert.rejects(proveProgramHtmlChainCaptures(binding, [captures[0], altered]));
  }
});

test("a paused or lost origin, limited output or failed final read cannot release public stock", async () => {
  const page = endpoint(heavyProvider);
  const local = budget();
  const run = (read, claim = local, bytes = 524288) =>
    acquireInventory(page, read, claim, AbortSignal.timeout(2000), Date.now, bytes);
  const calls = [];
  const throttled = await run(async (url) => {
    calls.push(url);
    return url === page.url
      ? new Response(null, { status: 429, headers: { "retry-after": "60" } })
      : heavyStockResponse(url);
  });
  assert.deepEqual(throttled, { reason: "http", status: 429 });
  assert.equal(calls.length, 2);
  assert.equal((await run(heavyStockResponse)).reason, "originPaused");
  assert.equal((await run(heavyStockResponse, budget(), 40)).reason, "bodyTooLarge");
  let count = 0;
  const fenced = await run(
    async (url) => {
      count++;
      return heavyStockResponse(url);
    },
    async () => ({ finish: async () => false }),
  );
  assert.deepEqual(fenced, { reason: "deadline" });
  assert.equal(count, 1);
});

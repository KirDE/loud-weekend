import assert from "node:assert/strict";
import test from "node:test";
import { GET, POST } from "../app/api/analytics/page-view/route.ts";
import { db } from "./support/db.ts";
import { ANALYTICS_CONSENT_HEADER } from "../lib/privacy-analytics.mjs";
import { PRODUCT_EVENT_TYPE } from "../lib/product-events.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
process.env.PRODUCT_EVENTS_ENABLED = "true";
process.env.ANALYTICS_OPERATOR_TOKEN = "fixture-operator";
const url = "http://localhost/api/analytics/page-view/";
const day = new Date().toISOString().slice(0, 10);

test.beforeEach(async () => {
  await db.analyticsDaily.deleteMany();
  await db.productEventDaily.deleteMany();
});
test.after(() => db.$disconnect());

const count = async (body: object, type = "application/json") => {
  const headers = {
    [ANALYTICS_CONSENT_HEADER]: "1",
    "content-type": type,
    "sec-fetch-site": "same-origin",
  };
  const request = new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await POST(request)).status, 204);
};
const report = async (kind = "") => {
  const headers = { authorization: "Bearer fixture-operator" };
  return (await GET(new Request(`${url}?days=1&kind=${kind}`, { headers }))).json();
};

test("views of a page add up, also when they arrive together", async () => {
  const paths = ["/artists/", "/artists/", "/artists/", "/no/such/page/"];
  await Promise.all(paths.map((path) => count({ path, locale: "de" })));
  const { totalViews, counts } = await report();
  assert.equal(totalViews, 4);
  const rows = (counts as { day: string; path: string; views: number }[]).map(
    ({ day, path, views }) => ({ day, path, views }),
  );
  assert.deepEqual(rows, [
    { day, path: "/artists/", views: 3 },
    { day, path: "/other/", views: 1 },
  ]);
});

test("product events add up for each language", async () => {
  const event = "SEARCH_SUBMIT";
  for (const locale of ["de", "en", "de"]) await count({ event, locale }, PRODUCT_EVENT_TYPE);
  const { counts } = await report("product-events");
  assert.deepEqual(counts, [
    { day, event, locale: "de", count: 2 },
    { day, event, locale: "en", count: 1 },
  ]);
});

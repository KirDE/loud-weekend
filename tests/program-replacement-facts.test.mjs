import assert from "node:assert/strict";
import test from "node:test";
import { factsMissingFromPages } from "../lib/ingestion/recipe-program/replacement-facts.ts";

const origin = "https://organizer.example";
const published = {
  startDate: "2027-06-10",
  endDate: "2027-06-12",
  tickets: { ticketsUrl: `${origin}/tickets/` },
};
const page = (body, format = "html") => ({
  stepId: "entry",
  url: `${origin}/`,
  format,
  observedAt: "2026-12-01T00:00:00.000Z",
  body,
});
const missing = (candidate, body, { format, binding = {} } = {}) =>
  factsMissingFromPages({ candidate }, [page(body, format)], binding, published);

test("a changed date counts only when a captured page shows its day, month and year", () => {
  const moved = { startDate: "2027-06-17", endDate: "2027-06-19" };
  for (const body of [
    "<p>17.–19. Juni 2027</p>",
    "<p>June 17-19, 2027</p>",
    "<p>Du 17 au 19 juin 2027</p>",
    "<p>17-19 czerwca 2027</p>",
    "<p>17.–19.06.2027</p>",
    '<script type="application/ld+json">{"startDate":"2027-06-17","endDate":"2027-06-19"}</script>',
  ])
    assert.deepEqual(missing(moved, body), [], body);
  for (const body of [
    "<p>10.–12. Juni 2027</p>",
    "<p>17.–19. Juli 2027</p>",
    "<p>17.–19. Juni 2026</p>",
    "<p>117 bands, 219 stages, Juni 2027</p>",
    "",
  ])
    assert.deepEqual(missing(moved, body), ["startDate", "endDate"], body);
});

test("a changed ticket link counts only when a page links to it or the reviewed binding names it", () => {
  const ticketsUrl = "https://shop.example/festival?id=7";
  const link = { ticketsUrl };
  assert.deepEqual(missing(link, `<a href="${ticketsUrl}">Tickets</a>`), []);
  assert.deepEqual(missing({ ticketsUrl: `${origin}/shop/` }, '<a href="/shop/">Shop</a>'), []);
  assert.deepEqual(missing(link, JSON.stringify({ url: ticketsUrl }), { format: "json" }), []);
  assert.deepEqual(
    missing(link, "", { binding: { ticketSupplement: { purchaseUrl: ticketsUrl } } }),
    [],
  );
  for (const body of [
    '<a href="https://shop.example/festival?id=8">Tickets</a>',
    `<p>${ticketsUrl}</p>`,
    `<!-- <a href="${ticketsUrl}">Tickets</a> -->`,
  ])
    assert.deepEqual(missing(link, body), ["ticketsUrl"], body);
});

test("published facts and results without a candidate need no new evidence", () => {
  const { tickets, ...dates } = published;
  assert.deepEqual(missing({ ...dates, ...tickets }, ""), []);
  assert.deepEqual(factsMissingFromPages({}, [page("")], {}, published), []);
});

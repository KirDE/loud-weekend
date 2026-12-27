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

test("a changed date counts in Latvian, Estonian and year-first forms, a wrong date does not", () => {
  const dates = (month, start, end) => {
    const prefix = `2027-${String(month).padStart(2, "0")}-`;
    return { startDate: prefix + start, endDate: prefix + end };
  };
  const both = ["startDate", "endDate"];
  for (const [text, month] of [
    ["2027. gada 24.–26. jūnijā", 6],
    ["NO 2027. GADA 24. LĪDZ 26. JŪNIJAM", 6],
    ["2027. gada 24., 25. un 26. jūlijā", 7],
    ["no 2027. gada 24. aprīļa līdz 26. aprīlim", 4],
    ["2027. gada 24.–26. septembrī", 9],
    ["24.-26. juunil 2027", 6],
    ["24. juunist 26. juunini 2027", 6],
    ["24. kuni 26. juulini 2027", 7],
    ["24.–26. mail 2027", 5],
    ["24.–26. septembril 2027", 9],
    ["2027.06.24-26", 6],
    ["2027. 06. 24. – 26.", 6],
    ["2027. 06. 24. 2027. 06. 26.", 6],
    ["2027.06.24. 2027.06.26.", 6],
    ["2027/06/24 – 2027/06/26", 6],
    ["2027.06.24-2027.06.26", 6],
    ["24.06.2027-26.06.2027", 6],
    ["24/06/2027-26/06/2027", 6],
    ["Festival 2027/24.06.-26.06.", 6],
  ]) {
    const body = `<p>${text}</p>`;
    assert.deepEqual(missing(dates(month, 24, 26), body), [], text);
    assert.deepEqual(missing(dates(month, 17, 19), body), both, text);
    assert.deepEqual(missing(dates(month, 24, 26), body.replaceAll("2027", "2026")), both, text);
    assert.deepEqual(missing(dates(month - 1, 24, 26), body), both, text);
    assert.deepEqual(missing(dates(month + 1, 24, 26), body), both, text);
  }
  // "2027-05-06" in the middle is the end of one date and the start of the next.
  assert.deepEqual(missing(dates(6, "03", "05"), "<p>03-06-2027-05-06-2027</p>"), []);
  // The full stop after a year may also end a day-first date or a heading.
  for (const [text, start, end] of [
    ["3. 6. 2027. 5. 6. 2027.", "03", "05"],
    ["3. 6. 2027. 4. 6. 2027. 5. 6. 2027.", "03", "05"],
    ["12. 12. 2026. 5. 6. – 7. 6. 2027.", "05", "07"],
    ["12. 12. 2026. 5. 6. – 7. 6. Festival 2027", "05", "07"],
    ["Festival 2027. 5. 6. – 7. 6.", "05", "07"],
    ["Festival 2027. 5. 6. 2027. 7. 6. 2027.", "05", "07"],
  ]) {
    const swapped = { startDate: `2027-${start}-06`, endDate: `2027-${end}-06` };
    assert.deepEqual(missing(dates(6, start, end), `<p>${text}</p>`), [], text);
    assert.deepEqual(missing(swapped, `<p>${text}</p>`), both, text);
  }
});

test("a case form or a year-first date is not read as another word, month or day", () => {
  for (const [startDate, text] of [
    ["2027-05-24", "24.–26. Juni 2027. Mail: info@organizer.example"],
    ["2027-05-24", "24.–26. Juni 2027. Tel. 12 24 Mail: info@organizer.example"],
    ["2027-05-24", "Juni 2027, Hauptstraße 24. Mail: info@organizer.example"],
    ["2027-05-24", "Juni 2027, Hauptstr. 24. mail@organizer.example"],
    ["2027-07-24", "24. juunist 2. juulini 2027"],
    ["2027-07-06", "2027.06.07-09"],
    ["2027-09-07", "2027.06.07-09"],
    ["2027-07-06", "2027. 06. 07. – 09."],
    ["2027-06-07", "2027.06.28-07.02"],
    ["2027-06-07", "2027. 06. 28. – 07. 02."],
    ["2027-06-02", "2027.06.28 – 02. 07."],
    ["2027-06-18", "2027.06.24-18:00"],
    ["2027-06-18", "2027-06-24 - 18:00"],
    ["2027-06-20", "2027-06-24 - 20 bands"],
    ["2027-06-24", "2026.06.24-26 © 2027"],
  ])
    assert.deepEqual(missing({ startDate }, `<p>${text}</p>`), ["startDate"], text);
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

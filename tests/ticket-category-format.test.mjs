import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FestivalTicketOffers } from "../components/FestivalTicketOffers.tsx";
import { ticketOfferProposalSchema } from "../lib/domain/ticket-offer-review.ts";

const shared = {
  sourceUrl: "https://tier-fixture.example/",
  observedAt: "2026-12-01T10:00:00.000Z",
};
const category = (kind, { suffix = "", amountMinor = 25000, currency = "CHF", ...rest } = {}) => ({
  key: `tier-fixture-2027-${kind}${suffix}`,
  kind,
  label: "Source name",
  status: "unknown",
  price: { amountMinor, currency, fees: "unknown" },
  saleDateText: null,
  ...shared,
  excerpt: "Source name, tickets available now",
  ...rest,
});
const batch = (offers, rest = {}) => ({
  festivalSlug: "tier-fixture",
  editionYear: 2027,
  ...shared,
  offers,
  warnings: [],
  ...rest,
});
const accepted = (offers, rest) => ticketOfferProposalSchema.safeParse(batch(offers, rest)).success;
const onSale = { status: "available", stockText: "tickets available now" };

test("one snapshot holds camping, VIP and several day tickets in the currency of the source", () => {
  const offers = [
    category("full_pass", { days: 6, ...onSale }),
    category("day_pass", { suffix: "-friday" }),
    category("day_pass", { suffix: "-saturday" }),
    category("camping", { price: null }),
    category("vip", { currency: "HUF", amountMinor: 32_000_000 }),
  ];
  assert.deepEqual(ticketOfferProposalSchema.parse(batch(offers)).offers, offers);
  assert.equal(accepted([category("full_pass", { days: 3 })]), true, "one category is enough");
});

test("a snapshot stays bounded and its categories stay distinct", () => {
  const dayTickets = (count) =>
    Array.from({ length: count }, (_, index) => category("day_pass", { suffix: `-${index}` }));
  assert.equal(accepted(dayTickets(20)), true);
  assert.equal(accepted(dayTickets(21)), false);
  assert.equal(accepted([]), false);
  assert.equal(accepted([category("vip"), category("vip")]), false, "duplicate key");
  for (const change of [
    { suffix: "gold" },
    { suffix: "-Gold lounge" },
    { key: "tier-fixture-2026-vip" },
    { key: "tier-fixture-2027-camping" },
    { sourceUrl: "https://other.example/" },
    { currency: "ZZZ" },
    { currency: "chf" },
    { days: 0 },
    { days: 2.5 },
  ])
    assert.equal(accepted([category("vip", change)]), false, JSON.stringify(change));
  assert.equal(accepted([category("day_pass", { days: 3 })]), false, "a day ticket has no length");
});

test("a category is available only with the statement of ordinary stock from its evidence", () => {
  assert.equal(accepted([category("camping", onSale)]), true);
  for (const change of [
    { status: "available" },
    { ...onSale, stockText: "in stock" },
    { ...onSale, status: "unknown" },
    { ...onSale, status: "sold_out" },
  ])
    assert.equal(accepted([category("camping", change)]), false, JSON.stringify(change));
});

test("snapshots from before the new fields keep the exact text behind their digest", () => {
  const eur = { currency: "EUR", amountMinor: 38900, label: "Full pass", excerpt: "Full pass" };
  const passes = [
    category("full_pass", { ...eur, status: "sold_out" }),
    category("day_pass", { status: "not_on_sale", price: null, saleDateText: "7 juillet - 13h" }),
  ];
  const resale = {
    url: "https://tier-fixture.example/resale",
    ...shared,
    officeHash: "b".repeat(64),
    pageHash: "c".repeat(64),
  };
  for (const stored of [
    batch(passes),
    batch(passes, { resale }),
    batch([category("standard_pass", eur)]),
  ])
    assert.equal(JSON.stringify(ticketOfferProposalSchema.parse(stored)), JSON.stringify(stored));
});

const render = (locale, offers) =>
  renderToStaticMarkup(
    React.createElement(FestivalTicketOffers, { value: batch(offers), locale }),
  ).replace(/\u00a0/g, " ");
const headings = (locale, offers) =>
  [...render(locale, offers).matchAll(/<h3>(.*?)<\/h3>/g)].map(([, heading]) => heading);

for (const [locale, available, threeDays, fullPass, dayPass, camping, vip] of [
  ["en", "Available", "Full pass · 3 days", "Full pass", "One-day pass", "Camping", "VIP ticket"],
  [
    "de",
    "Verfügbar",
    "Festivalpass · 3 Tage",
    "Festivalpass",
    "Tagesticket",
    "Camping",
    "VIP-Ticket",
  ],
  [
    "ru",
    "В продаже",
    "Полный абонемент · 3 дня",
    "Полный абонемент",
    "Однодневный билет",
    "Кемпинг",
    "VIP-билет",
  ],
])
  test(`the page names each category without inventing the length of a pass in ${locale}`, () => {
    const kinds = ["full_pass", "day_pass", "camping", "vip"].map((kind) => category(kind));
    assert.deepEqual(headings(locale, kinds), [fullPass, dayPass, camping, vip]);
    assert.deepEqual(headings(locale, [category("full_pass", { days: 3 })]), [threeDays]);
    assert.deepEqual(
      headings(locale, [
        category("vip", { label: "Lounge", suffix: "-lounge" }),
        category("vip", { label: "Backstage", suffix: "-backstage" }),
      ]),
      [`${vip} · Lounge`, `${vip} · Backstage`],
    );
    assert.ok(
      render(locale, [category("camping", onSale)]).includes(`<strong>${available}</strong>`),
    );
  });

test("a price uses the decimal places of ISO 4217, not the default of the runtime", () => {
  for (const [currency, amountMinor, expected] of [
    ["EUR", 38900, "€389.00"],
    ["HUF", 13_490_050, "HUF 134,900.50"],
    ["ISK", 34900, "ISK 34,900"],
    ["KWD", 45500, "KWD 45.500"],
  ])
    assert.ok(
      render("en", [category("vip", { currency, amountMinor })]).includes(`<p>${expected}</p>`),
      currency,
    );
});

test("a price says whether the source includes its ticket fees", () => {
  const price = (fees) => ({ price: { amountMinor: 25000, currency: "CHF", fees } });
  const show = (locale, fees) =>
    renderToStaticMarkup(
      React.createElement(FestivalTicketOffers, {
        locale,
        value: batch([category("full_pass", price(fees))]),
      }),
    );
  for (const [locale, included, unknown] of [
    ["en", "Ticket fees included", "Fees: unknown"],
    ["de", "Inklusive Ticketgebühren", "Gebühren: unbekannt"],
    ["ru", "Включая билетные сборы", "Комиссии неизвестны"],
  ]) {
    assert.ok(show(locale, "included").includes(included));
    assert.ok(!show(locale, "included").includes(unknown));
    assert.ok(show(locale, "unknown").includes(unknown));
  }
  assert.equal(accepted([category("vip", price("none"))]), false);
});

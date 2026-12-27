import assert from "node:assert/strict";
import test from "node:test";
import { diffFestival } from "../lib/ingestion/diff.ts";
import {
  eventOfPublication,
  notificationEventsForChanges,
  uniqueNotificationEvents,
} from "../lib/ingestion/notification-events.ts";

const at = "2026-12-01T10:00:00.000Z";
const edition = {
  slug: "test-fest",
  name: "Test Fest",
  editionYear: 2027,
  status: "confirmed",
  headliners: [],
  lineup: [],
};

const eventsFor = (current, candidate) => {
  const festival = { ...edition, ...current };
  return notificationEventsForChanges(festival, diffFestival(festival, candidate), at);
};
const alerts = (current, candidate) =>
  eventsFor(current, candidate).map(({ type, message }) => [type, message]);

test("first official dates are one announcement of the whole interval", () => {
  const candidate = { startDate: "2027-07-28", endDate: "2027-07-31" };
  assert.deepEqual(alerts({}, candidate), [
    ["FESTIVAL_DATE_MOVED", "festival dates announced: 2027-07-28 to 2027-07-31"],
  ]);
  const [{ payload }] = eventsFor({}, candidate);
  assert.deepEqual(
    payload.dateChanges.map(({ field, after }) => [field, after]),
    [
      ["startDate", "2027-07-28"],
      ["endDate", "2027-07-31"],
    ],
  );
});

test("a missing end date completes the announced interval without a move", () => {
  assert.deepEqual(alerts({ startDate: "2027-07-28" }, { endDate: "2027-07-31" }), [
    ["FESTIVAL_DATE_MOVED", "festival dates announced: 2027-07-28 to 2027-07-31"],
  ]);
});

test("moved dates are one event with the resulting interval, also when one date stays", () => {
  const current = { startDate: "2027-07-28", endDate: "2027-07-31" };
  assert.deepEqual(alerts(current, { startDate: "2027-08-04", endDate: "2027-08-07" }), [
    ["FESTIVAL_DATE_MOVED", "festival dates moved: 2027-08-04 to 2027-08-07"],
  ]);
  assert.deepEqual(alerts(current, { ...current, endDate: "2027-08-01" }), [
    ["FESTIVAL_DATE_MOVED", "festival dates moved: 2027-07-28 to 2027-08-01"],
  ]);
});

test("a one-day edition names its date once", () => {
  assert.deepEqual(alerts({}, { startDate: "2027-07-28", endDate: "2027-07-28" }), [
    ["FESTIVAL_DATE_MOVED", "festival dates announced: 2027-07-28"],
  ]);
});

test("only a transition to available stock announces ticket sales, once", () => {
  const ticketsUrl = "https://tickets.example.test/2027";
  assert.deepEqual(
    alerts({ ticketStatus: "not_on_sale" }, { ticketStatus: "available", ticketsUrl }),
    [["TICKETS_ON_SALE", "tickets on sale: available"]],
  );
  for (const ticketStatus of ["available", "low"])
    assert.deepEqual(
      alerts(
        { ticketStatus, ticketsUrl: "https://tickets.example.test/old" },
        { ticketStatus, ticketsUrl },
      ),
      [],
    );
});

test("a pass sellout alerts once and day tickets never announce a sale", () => {
  const history = (...states) =>
    states
      .slice(1)
      .flatMap((after, index) =>
        eventsFor({ ticketStatus: states[index] }, { ticketStatus: after }),
      );
  for (const state of ["sold_out", "day_tickets_only"])
    assert.deepEqual(
      history("available", state).map(({ dedupeKey, message }) => [dedupeKey, message]),
      [["festival:test-fest:2027:TICKETS_SOLD_OUT:sold_out", "festival pass sold out"]],
    );
  assert.deepEqual(history("sold_out", "day_tickets_only", "sold_out"), []);
  // Returned passes or an unclear check between the two states do not repeat the alert.
  for (const between of ["available", "unknown", "unavailable"]) {
    const events = history("low", "day_tickets_only", between, "sold_out");
    const sellouts = events.filter(({ type }) => type === "TICKETS_SOLD_OUT");
    assert.equal(sellouts.length, 2);
    assert.equal(uniqueNotificationEvents(sellouts).length, 1);
  }
});

test("only dates and ticket states are news again when they return", () => {
  const [sale] = eventsFor({ ticketStatus: "sold_out" }, { ticketStatus: "available" });
  const [act] = eventsFor({}, { lineup: ["One"] });
  assert.notEqual(
    eventOfPublication(sale, "publication-1").dedupeKey,
    eventOfPublication(sale, "publication-2").dedupeKey,
  );
  assert.deepEqual(eventOfPublication(act, "publication-1"), act);
  // Few tickets left means that they were on sale before.
  assert.deepEqual(alerts({ ticketStatus: "low" }, { ticketStatus: "available" }), []);
});

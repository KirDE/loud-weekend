import assert from "node:assert/strict";
import test from "node:test";
import { notificationEventsForChanges } from "../lib/ingestion/notification-events.ts";
import { composeMessage } from "../lib/notification-message.ts";

const url = (slug) => `https://loudweekend.eu/festivals/${slug}/2027/`;
const events = (slug, changes) =>
  notificationEventsForChanges({ slug, name: `Fest ${slug}`, editionYear: 2027 }, changes, "now");
const added = (count) =>
  Array.from({ length: count }, (_, index) => ({ kind: "artist_added", after: `Band ${index}` }));
const moved = { kind: "date_changed", field: "startDate", before: "2027-07-01" };
const returnedDates = ["2027-07-15", "2027-07-08", "2027-07-15"].map((after) => ({
  ...moved,
  after,
}));
const returnedTickets = ["available", "sold_out", "available"].map((after) => ({
  kind: "ticket_status_changed",
  after,
}));
/** Each publication has events of its own. */
const published = (slug, changes) => changes.flatMap((change) => events(slug, [change]));

test("a single change keeps its own text", () => {
  assert.deepEqual(composeMessage("EMAIL", events("one", added(1)), "en"), {
    title: "Fest one",
    text: `New artist: Band 0\n${url("one")}\n\nChange or stop alerts: https://loudweekend.eu/notifications/`,
    message: "New artist: Band 0",
    url: url("one"),
    settings: { label: "Change or stop alerts", url: "https://loudweekend.eu/notifications/" },
  });
});

test("every kind of change has a text without internal values in each language", () => {
  const ticket = (before, after) => ({ kind: "ticket_status_changed", before, after });
  const changes = [
    { kind: "date_changed", field: "startDate", after: "2027-07-30" },
    { kind: "date_changed", field: "endDate", after: "2027-08-01" },
    ticket("unknown", "available"),
    ticket("available", "low"),
    ticket("low", "day_tickets_only"),
    { kind: "timetable_published", after: "2027-07-30 to 2027-08-01" },
    { kind: "headliner_added", after: "Motörhead" },
    { kind: "artist_removed", before: "Old band" },
  ];
  const text = (language, list = changes) =>
    composeMessage("EMAIL", events("one", list), language).message.replace(
      /\s+(?=\p{Pd})|(?<=\p{Pd})\s+/gu,
      " ",
    );
  assert.deepEqual(text("en").split("\n"), [
    "Dates announced: 30 July – 1 August 2027",
    "Tickets are on sale.",
    "Only a few tickets are left.",
    "The festival pass is sold out.",
    "The timetable is published.",
    "New artist: Motörhead",
    "Cancelled: Old band",
  ]);
  assert.deepEqual(text("de").split("\n"), [
    "Termin steht fest: 30. Juli – 1. August 2027",
    "Tickets sind im Verkauf.",
    "Es gibt nur noch wenige Tickets.",
    "Der Festivalpass ist ausverkauft.",
    "Der Zeitplan ist veröffentlicht.",
    "Neu im Line-up: Motörhead",
    "Abgesagt: Old band",
  ]);
  assert.deepEqual(text("ru").split("\n"), [
    "Объявлены даты: 30 июля – 1 августа 2027 г.",
    "Билеты в продаже.",
    "Билеты заканчиваются.",
    "Абонементы распроданы.",
    "Расписание опубликовано.",
    "Новый артист: Motörhead",
    "Отменено выступление: Old band",
  ]);
  assert.equal(text("en", [{ ...moved, after: "2027-07-02" }]), "New dates: 2 July 2027");
});

test("a state that returned is named once, at the end", () => {
  const text = (changes) => composeMessage("EMAIL", published("one", changes), "en").message;
  assert.equal(text(returnedDates), "New dates: 8 July 2027\nNew dates: 15 July 2027");
  assert.equal(text(returnedTickets), "The festival pass is sold out.\nTickets are on sale.");
});

test("a shortened message names the current dates and ticket state before all others", () => {
  const changes = [...returnedDates, ...returnedTickets];
  for (const [count, shown] of [
    [7, "New dates: 15 July 2027\nTickets are on sale.\nand 2 more changes"],
    [9, "New dates: 15 July 2027\nand 3 more changes"],
  ]) {
    const slugs = Array.from({ length: count }, (_, index) => `f${index}`);
    const list = slugs.flatMap((slug) => published(slug, changes));
    assert.deepEqual(
      composeMessage("WEB_PUSH", list, "en").message.split("\n\n"),
      slugs.map((slug) => `Fest ${slug}\n${shown}\n${url(slug)}`),
    );
  }
  const { message } = composeMessage(
    "WEB_PUSH",
    published("one", [...changes, ...added(300)]),
    "en",
  );
  assert.match(
    message,
    /^New dates: 15 July 2027\nTickets are on sale\.\nNew artists \(\d+\): .+\nand \d+ more changes$/,
  );
});

test("artists are listed together, after the other changes of their festival", () => {
  const changes = [
    ...added(2),
    { kind: "artist_removed", before: "Old band" },
    { ...moved, after: "2027-07-02" },
  ];
  const watched = { ...events("one", added(1))[0], payload: {}, message: "Band 7 — Fest one 2027" };
  // The same event text from two sources counts once.
  const { message } = composeMessage(
    "EMAIL",
    [watched, ...events("one", changes), ...events("one", changes)],
    "en",
  );
  assert.equal(
    message,
    "New dates: 2 July 2027\nBand 7 — Fest one 2027\n" +
      "New artists (2): Band 0, Band 1\nCancelled: Old band",
  );
});

for (const [channel, limit] of [
  ["TELEGRAM", 4096],
  ["WEB_PUSH", 1000],
  ["EMAIL", 20_000],
])
  test(`${channel}: a long message is cut to the limit and says what is missing`, () => {
    const text = (changes) => {
      const { title, text } = composeMessage(channel, changes, "en");
      // Telegram gets exactly this, email and web push a little less.
      const { length } = `${title}\n${text}`;
      assert.ok(length <= limit, `${length} characters`);
      assert.ok(length > limit - 150, `${length} characters`);
      const [content, settings] = `${title}\n${text}`.split(/\n\n(?=Change or stop alerts: )/);
      assert.ok(settings);
      return content;
    };
    // Every length near the limit, not only the one of these names.
    for (let count = 0; count < 12; count++)
      text(events("one", [...added(3000), { kind: "artist_added", after: "x".repeat(count + 1) }]));
    // One festival: every change is either named or counted, and the link leads to the rest.
    const one = text(events("one", [...added(3000), { ...moved, after: "2027-07-02" }]));
    const [, shown, names, hidden, link] = one.match(
      /^Fest one\nNew dates: 2 July 2027\nNew artists \((\d+)\): (.+)\nand (\d+) more changes\n(.+)$/,
    );
    assert.equal(names.split(", ").length, Number(shown));
    assert.equal(Number(shown) + Number(hidden), 3000);
    assert.equal(link, url("one"));

    // Several festivals: each keeps its section and its link.
    const slugs = ["a", "b", "c"];
    const several = text(slugs.flatMap((slug) => events(slug, added(2000))));
    for (const slug of slugs) {
      const section = several.split("\n\n").find((part) => part.includes(`Fest ${slug}\n`));
      const [, shown, hidden] = section.match(
        /New artists \((\d+)\): .+\nand (\d+) more changes\n/,
      );
      assert.equal(Number(shown) + Number(hidden), 2000);
      assert.ok(section.endsWith(url(slug)));
    }

    // More festivals than fit: the rest is counted, and the link leads to all announcements.
    const all = text(
      Array.from({ length: 400 }, (_, index) => events(`f${index}`, added(1))).flat(),
    );
    const sections = all.split("\n\n");
    const [count, announcements] = sections.pop().split(" more changes at other festivals\n");
    assert.equal(count, `and ${400 - sections.length}`);
    assert.equal(announcements, "https://loudweekend.eu/announcements/");
  });

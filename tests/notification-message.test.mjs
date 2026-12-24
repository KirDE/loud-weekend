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

test("a single change keeps its own text", () => {
  assert.deepEqual(composeMessage("EMAIL", events("one", added(1))), {
    title: "Fest one",
    message: "artist added: Band 0",
    url: url("one"),
  });
});

test("artists are listed together, after the other changes of their festival", () => {
  const changes = [
    ...added(2),
    { kind: "artist_removed", before: "Old band" },
    { ...moved, after: "2027-07-02" },
  ];
  const watched = { ...events("one", added(1))[0], message: "Band 7 — Fest one 2027" };
  // The same event text from two sources counts once.
  const { message } = composeMessage("EMAIL", [
    watched,
    ...events("one", changes),
    ...events("one", changes),
  ]);
  assert.equal(
    message,
    "festival dates moved: 2027-07-02\nBand 7 — Fest one 2027\n" +
      "2 artists added: Band 0, Band 1\nartist cancelled: Old band",
  );
});

for (const [channel, limit] of [
  ["TELEGRAM", 4096],
  ["WEB_PUSH", 1000],
  ["EMAIL", 20_000],
])
  test(`${channel}: a long message is cut to the limit and says what is missing`, () => {
    const text = (changes) => {
      const { title, message, url } = composeMessage(channel, changes);
      const text = [title, message, url].filter(Boolean).join("\n");
      assert.ok(text.length <= limit, `${text.length} characters`);
      assert.ok(text.length > limit - 150, `${text.length} characters`);
      return text;
    };
    // One festival: every change is either named or counted, and the link leads to the rest.
    const one = text(events("one", [...added(3000), { ...moved, after: "2027-07-02" }]));
    const [, shown, names, hidden, link] = one.match(
      /^Fest one\nfestival dates moved: 2027-07-02\n(\d+) artists added: (.+)\nand (\d+) more changes\n(.+)$/,
    );
    assert.equal(names.split(", ").length, Number(shown));
    assert.equal(Number(shown) + Number(hidden), 3000);
    assert.equal(link, url("one"));

    // Several festivals: each keeps its section and its link.
    const slugs = ["a", "b", "c"];
    const several = text(slugs.flatMap((slug) => events(slug, added(2000))));
    for (const slug of slugs) {
      const section = several.split("\n\n").find((part) => part.includes(`Fest ${slug}\n`));
      const [, shown, hidden] = section.match(/(\d+) artists added: .+\nand (\d+) more changes\n/);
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
    assert.equal(announcements, "https://loudweekend.eu/en/announcements/");
  });

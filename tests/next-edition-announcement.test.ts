import assert from "node:assert/strict";
import test from "node:test";
import { readEditionAnnouncement } from "../lib/ingestion/next-edition-announcement.ts";

const read = (main: string, { head = "", rest = "" } = {}) =>
  readEditionAnnouncement(
    `<!doctype html><html><head>${head}</head><body><main>${main}</main>${rest}</body></html>`,
    2028,
    (text) => text.includes("Sample Fest"),
  );
const footer = "<footer>© Sample Fest 2028</footer>";

test("the name with a complete date range of the year is an announcement in every site language", () => {
  for (const dates of [
    "12.–14. Juli 2028",
    "12. bis 14. Juli 2028",
    "12 - 14 July, 2028",
    "12th to 14th July 2028",
    "July 12-14, 2028",
    "12 au 14 juillet 2028",
    "12 al 14 de julio de 2028",
    "12 a 14 de julho de 2028",
    "van 12 tot 14 juli 2028",
    "od 12 do 14 lipca 2028",
    "12. - 14. července 2028",
    "12.–14.7.2028",
    "12.07. – 14.07.2028",
    "12.–14. heinäkuuta 2028",
    "12.07.2028 – 14.07.2028",
    "12. Juli 2028 bis 14. Juli 2028",
    "12 July 2028 – 14 July 2028",
    "July 12, 2028 – July 14, 2028",
  ]) {
    const result = read(`<h1>Sample Fest</h1><p>${dates}</p>`);
    assert.deepEqual(
      result,
      { startDate: "2028-07-12", endDate: "2028-07-14", excerpt: `Sample Fest ${dates}` },
      dates,
    );
  }
  assert.deepEqual(read("<p>Sample Fest: 30 June – 2 July 2028</p><p>See you there.</p>"), {
    startDate: "2028-06-30",
    endDate: "2028-07-02",
    excerpt: "Sample Fest: 30 June – 2 July 2028",
  });
  const title = "<title>Sample Fest | 12th–14th July 2028</title>";
  assert.equal(read("<img alt='Logo'>", { head: title })?.startDate, "2028-07-12");
  const styled = "<b>Sample Fest</b><span>12<sup>th</sup>–14<sup>th</sup> July</span><i>2028</i>";
  assert.equal(read(styled)?.endDate, "2028-07-14");
});

test("a year, teaser, archive, hidden or contradictory text is no announcement", () => {
  const dates = "12–14 July 2028";
  const long = "Many words about the past season. ".repeat(12);
  for (const [reason, main, rest] of [
    ["copyright year", "<h1>Sample Fest</h1><p>12–14 July 2027</p>", footer],
    ["ticket teaser", "<h1>Sample Fest 2028</h1><p>Early tickets on sale now</p>", ""],
    ["single day", "<p>Sample Fest tickets from 12 January 2028</p>", ""],
    ["archive", "<h1>Sample Fest archive</h1><p>12–14 July 2025, 10–12 July 2026</p>", footer],
    ["other festival", `<p>Another Fest: ${dates}</p>`, ""],
    ["name far away", `<p>Sample Fest</p><p>${long}</p><p>Another Fest: ${dates}</p>`, ""],
    ["navigation", `<nav>Sample Fest ${dates}</nav>`, `<footer>Sample Fest ${dates}</footer>`],
    ["hidden", `<p hidden>Sample Fest ${dates}</p>`, `<script>"Sample Fest ${dates}"</script>`],
    ["two ranges", `<p>Sample Fest ${dates}</p><p>Sample Fest 19–21 July 2028</p>`, ""],
    ["two years", "<p>Sample Fest 12 July 2027 – 14 July 2028</p>", ""],
    ["impossible date", "<p>Sample Fest 30–31 February 2028</p>", ""],
    ["whole season", "<p>Sample Fest club nights 1 June – 31 August 2028</p>", ""],
    ["unknown month", "<p>Sample Fest 12–14 stages 2028</p>", ""],
  ])
    assert.equal(read(main, { rest }), undefined, reason);
});

test("dates with the year first are an announcement", () => {
  for (const dates of [
    "2028 m. liepos 12–14 d.",
    "2028 m. liepos 12 d. – 14 d.",
    "2028 liepos 12 – 14, Vilnius",
    "2028. gada 12.–14. jūlijs",
    "2028. gada 12. – 14. jūlijā",
    "2028. gada 12.-14.jūlijs",
    "no 2028. gada 12. līdz 14. jūlijam",
    "2028. július 12–14.",
    "2028. július 12. – 14. Budapest",
    "2028. júl. 12. – júl. 14.",
    "2028 July 12-14 Vilnius",
    "2028-07-12 – 2028-07-14",
    "2028.07.12-14",
    "2028. 07. 12. – 14.",
    "2028. 07. 12. – 2028. 07. 14.",
    // Other editions beside it keep their own year.
    "2027. július 8–10., 2028. július 12–14.",
    "2028 m. liepos 12–14 d., 2027 m. liepos 8–10 d.",
    "2027.07.08-10, 2028.07.12-14",
    "liepos 8–10 d., 2028 m. liepos 12–14 d.",
    "július 8–10., 2028. július 12–14.",
  ]) {
    const excerpt = `Sample Fest ${dates}`;
    const expected = { startDate: "2028-07-12", endDate: "2028-07-14", excerpt };
    assert.deepEqual(read(`<h1>Sample Fest</h1><p>${dates}</p>`), expected, dates);
  }
  for (const dates of [
    "2028 m. birželio 30 d. – liepos 2 d.",
    "2028. gada 30. jūnijs – 2. jūlijs",
    "2028. június 30. – július 2.",
    "2028-06-30 – 2028-07-02",
  ]) {
    const { startDate, endDate } = read(`<p>Sample Fest ${dates}</p>`) ?? {};
    assert.deepEqual([startDate, endDate], ["2028-06-30", "2028-07-02"], dates);
  }
});

test("a year counts for one date, whatever text stands beside it", () => {
  const others = [
    "Messehallen 1–3",
    "Hauptstrasse 12–14, Berlin",
    "Ages 6–12 free",
    "Tickets 50–90 EUR",
    "Camping 11–15 juillet",
    "July 10–11: early camping",
    "August 2–4: Another Fest",
    "12. 7. Anreise",
  ];
  for (const dates of ["12.–14. Juli 2028", "July 12–14, 2028", "12.07.2028 – 14.07.2028"])
    for (const other of others)
      for (const [text, excerpt = text] of [
        [`${dates}. ${other}`],
        [`${dates}</p><p>${other}`, `${dates} ${other}`],
      ])
        assert.deepEqual(
          read(`<h1>Sample Fest</h1><p>${text}</p>`),
          { startDate: "2028-07-12", endDate: "2028-07-14", excerpt: `Sample Fest ${excerpt}` },
          text,
        );
  for (const text of [
    "2028-07-12 – 2028-07-14</p><p>Halle 1–3",
    "12.–14. jūlijs 2028. gadā",
    // With an English name between two years the second one counts.
    "since 2009. July 12–14, 2028",
    "since 2009. July 12–14th, 2028",
    "2009</p><p>July 12–14, 2028",
  ])
    assert.equal(read(`<p>Sample Fest ${text}</p>`)?.endDate, "2028-07-14", text);
});

test("a year that starts no date range is no announcement", () => {
  for (const text of [
    "2027 July 12–14</p><p>© Sample Fest 2028",
    "© 2028</p><p>July 12–14",
    "Copyright 2020–2028</p><p>Liepos 12–14 d.",
    "2027. július 12–14. 2028-ban újra!",
    "2026. július 10–12., 2027. július 12–14.</p><p>2028. július",
    "2027. gada 12.–14. jūlijs, 2026. gada 10.–12. jūlijs, 2028. gads",
    "2028 July 12–14, 2027",
    "2027 m. liepos 12–14, 2028 m. – netrukus",
    "2026 liepos 10–12, 2027 liepos 12–14, 2028 – jau greitai",
    "2026. július 10–12</p><p>2027. július 12–14</p><p>2028. hamarosan",
    "2027. július 12 – 14</p><p>2028. hamarosan",
    "© 2020–2027. 2027. július 12–14. 2028-ban újra!",
    "2009–2028</p><p>Liepos 12–14 d.",
    "tickets until 12 March 2028</p><p>July 12–14",
    "tickets until March 12, 2028</p><p>July 12–14",
    "12–14 липня 2028</p><p>July 10–11: early camping",
    "Bilietai iki 2028 m. liepos 12 d.",
    "Biļetes līdz 2028. gada 12. jūlijam",
    "Jegyek 2028. július 12-ig",
    "Tickets until 2028-07-12",
    "2028 m. liepa",
    "2028. gada jūlijs",
    "2028. július",
    "2028-07",
    "2028 m. liepos 12 – 14 grupių",
    "2028. július 12. – 14 zenekar",
    "2028 m. liepos 12 – 14 €",
    "2028. július 1. – 14 000 Ft",
    "2028. július 1. – 14.000 Ft",
    "2028 July 1 - 14€",
    "2028. július 12–14:00",
    "2028-07-12 – 14:00",
    "2028-07-12 10:10 – 2028-07-14 23:00",
    "2028 m. liepos 12–40 d.",
  ])
    assert.equal(read(`<p>Sample Fest ${text}</p>`), undefined, text);
});

test("a long hostile page is read quickly", () => {
  const started = performance.now();
  for (const part of [
    "2028. 1",
    "2028 m. a 1 d. - ",
    "2028. gada 1. - ",
    "© 2028 ",
    "2028 July 1 - ",
  ]) {
    const text = `Sample Fest ${part.repeat(300)}`.slice(0, 290);
    assert.equal(read(`<p>${text}</p>`.repeat(200)), undefined, part);
    assert.equal(read(`<p>Sample Fest ${part.repeat(5_000)}</p>`), undefined, part);
  }
  assert.ok(performance.now() - started < 5000);
});

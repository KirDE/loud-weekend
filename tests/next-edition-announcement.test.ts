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

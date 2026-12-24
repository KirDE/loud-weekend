import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { load } from "cheerio";

const require = createRequire(import.meta.url);
const markup =
  '<main><section class="day"><h2>Friday</h2><ul><li><a href="/act">Act</a></li><li>Break</li></ul></section>' +
  '<section><ul><li><a href="/other">Other</a></li></ul></section></main>';

for (const [mode, parse] of [
  ["ESM", load],
  ["CommonJS", require("cheerio").load],
]) {
  test(`Cheerio ${mode}: raw CSS delimiters cannot start a selector name`, () => {
    const $ = parse(markup);
    for (const selector of ["a, {b", "a, }b", "@media", "a, (b"]) {
      assert.throws(() => $(selector), /Empty sub-selector/, selector);
    }
  });

  test(`Cheerio ${mode}: nested selectors keep their matches`, () => {
    const $ = parse(markup);
    const text = (selection) => selection.toArray().map((node) => $(node).text());
    assert.deepEqual(text($("section:has(> h2) li:not(:has(a))")), ["Break"]);
    assert.deepEqual(text($("main > :not(:is(.day, :has(h2))) a")), ["Other"]);
    assert.deepEqual(text($("li").filter(":has(a:not([href='/act']))")), ["Other"]);
    assert.deepEqual(text($("section:has(li:nth-child(2)) a:first")), ["Act"]);
    assert.equal($(":is(".repeat(200) + "a" + ")".repeat(200)).length, 2);
  });
}

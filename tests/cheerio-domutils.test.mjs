import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { load } from "cheerio";

const require = createRequire(import.meta.url);
const markup =
  '<main><section><a href="/act">Band &amp; Guest</a></section><section><a>Other</a></section></main>';

for (const [mode, parse] of [
  ["ESM", load],
  ["CommonJS", require("cheerio").load],
]) {
  test(`Cheerio ${mode}: HTML and XML selectors work across the DOM adapter`, () => {
    for (const xml of [false, true]) {
      const $ = parse(markup, { xml });
      assert.equal($("main > section:has(a[href]) a").text(), "Band & Guest");
      assert.equal($("section").eq(1).prev().find("a").attr("href"), "/act");
      assert.equal($("main,section").find("a").length, 2);
      assert.equal($("section + section a").text(), "Other");
      assert.equal($("a").filter("[href]").length, 1);
    }
  });
}

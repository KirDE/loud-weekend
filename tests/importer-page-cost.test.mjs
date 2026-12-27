import assert from "node:assert/strict";
import { test } from "node:test";
import { load } from "cheerio";
import { copyVisibleDescendants } from "../lib/ingestion/recipe-program/candidate-edition-witness.ts";
import { readProgramCardLineup } from "../lib/ingestion/recipe-program/card-witness.ts";
import {
  admissionEnabled,
  admissionVisible,
  readVisibleLineupText,
} from "../lib/ingestion/recipes/admission-evidence.ts";
import {
  loadPage,
  nestsWithinLimit,
  removeBranches,
  withCompactText,
} from "../lib/ingestion/recipes/page-branches.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";

const nested = (content, depth = 1000) => "<b>".repeat(depth) + content + "</b>".repeat(depth);

test("a page nests at most as deep as in a browser and keeps its text and order", () => {
  const inner =
    "<i title=a>one<b>two</b></i><script>three</script><template>four</template>five<u>six</u>";
  const deep = loadPage("<div>".repeat(20_000) + inner);
  const depth = (node) => (node ? 1 + depth(node.parent) : 0);
  assert.equal(Math.max(...deep("i,b,script,u").toArray().map(depth)), 514);
  assert.equal(deep("div").length, 20_000);
  assert.equal(deep("i").next().text() + deep("script").text() + deep("u").text(), "twothreesix");
  assert.equal(deep("i").attr("title") + deep("i").text(), "aone");
  assert.equal(deep("template").text(), "");
  assert.equal(
    loadPage("<div>".repeat(500) + inner).html(),
    load("<div>".repeat(500) + inner).html(),
  );
});

test("a page with templates around the nesting limit can still be written out", () => {
  const write = (depth, markup) => {
    const html = loadPage("<div>".repeat(depth) + markup);
    const written = html.html();
    return [
      html("template").length,
      written.match(/<template>/g).length,
      written.match(/four|five/g),
    ];
  };
  const markup = "<template><p>four<template>five</template></p></template>";
  // The html and body elements count as two of the 512 levels.
  assert.deepEqual(write(500, markup), [2, 2, ["four", "five"]]);
  assert.deepEqual(write(508, markup), [2, 2, ["four"]]);
  for (const depth of [509, 510, 1000]) assert.deepEqual(write(depth, markup), [1, 1, null]);
  assert.deepEqual(write(0, "<template>".repeat(40_000)), [256, 256, null]);
});

test("each element of a deep heading is checked once for visibility", () => {
  const read = (content) => {
    const html = load(`<h3>${nested(content, 2000)}</h3>`);
    return withinCpuBudget(() => readVisibleLineupText(html, html("h3")));
  };
  assert.equal(read("Friday"), "Friday");
  assert.equal(read("Friday<i hidden>, moved</i>"), undefined);
});

test("links that share deep ancestors do not repeat the ancestor checks", () => {
  const links = "<a href='/act'>Act</a>".repeat(1000);
  const read = (markup) => {
    const html = load(markup);
    return withinCpuBudget(
      () =>
        html("a").filter(
          (_, node) => admissionVisible(html, html(node)) && admissionEnabled(html, html(node)),
        ).length,
    );
  };
  const page = nested(links) + `<div hidden>${links}</div>`;
  assert.equal(read(page + `<div aria-disabled="true">${links}</div>`), 1000);
});

test("a large hidden block is dropped from a copy without searching it again for each element", () => {
  const html = load(`<h3>Friday<span hidden>${"<br>".repeat(80_000)}</span></h3>`);
  const copy = withinCpuBudget(() => copyVisibleDescendants(html, html("h3")));
  assert.equal(copy.html(), "Friday");
});

test("removing branches leaves the same tree and sibling links as Cheerio", () => {
  const markup = "<p>a<i>b<i>c</i></i><b>d</b><i>e</i><i>f</i>g<u>h<i>j</i></u></p><i>k</i>";
  const [expected, actual] = [load(markup), load(markup)];
  const removed = actual("i");
  expected("i").remove();
  removeBranches(removed);
  assert.equal(actual.html(), expected.html());
  assert.deepEqual(removed.parent().toArray(), []);
  const links = (html) =>
    html("p")
      .contents()
      .toArray()
      .map(({ prev, next }) => [prev, next].map((node) => node && html(node).text()));
  assert.deepEqual(links(actual), links(expected));
});

test("matches may contain each other only up to eight levels deep", () => {
  const accepts = (markup) => nestsWithinLimit(load(markup)("p"));
  const chain = (levels, separator) => ("<p>" + separator).repeat(levels);
  assert.equal(accepts(chain(8, "<object>")), true);
  assert.equal(accepts(chain(9, "<object>")), false);
  assert.equal(accepts(chain(9, "<template>")), false);
  assert.equal(accepts(nested("<p>Term</p>".repeat(1000))), true);
});

test("only matches with the wanted text are kept, whatever ordinary wrappers also match", () => {
  const read = (markup) => {
    const kept = withCompactText(load(markup)("p"), (text) => text === "Café2027");
    return kept.toArray().map((node) => node.attribs.id);
  };
  const wanted = "<p id=a> Caf<b>e\u0301</b> <!--x-->20\n27</p><p id=b>Café 2026</p><p id=c></p>";
  assert.deepEqual(read(wanted), ["a"]);
  assert.deepEqual(read(`<p id=d><object><p id=e><object>${wanted}`), ["a"]);
  assert.deepEqual(read("<p id=d><object><p id=e>Café 2027"), ["d", "e"]);
  const long = "<b>x</b>".repeat(20_000);
  assert.deepEqual(
    withinCpuBudget(() => read("<p><object>".repeat(1000) + wanted + long)),
    ["a"],
  );
});

const padding = " ".repeat(80_000);
const scripts = "<script type='application/json'>1</script>".repeat(2000);
for (const [name, markup] of [
  ["an unclosed tag", "<" + "a".repeat(80_000)],
  ["whitespace inside a tag", `<p${padding}>`],
  ["whitespace inside a style", `<p style="display:inline${padding}none">`],
  ["many deeply nested scripts", `<div inert>${nested(scripts)}</div>`],
  ["many blocks side by side", "<p>".repeat(60_000)],
  ["many blocks in extreme nesting", "<div>".repeat(10_000) + "<p></p>".repeat(40_000)],
  ["a template in extreme nesting", "<div>".repeat(1000) + "<template><p>Old</p></template>"],
])
  test(`dated cards on a page with ${name} keep their result`, () => {
    const body = datedLineupFixtureHtml().replace("</body>", markup);
    const { value } = withinCpuBudget(() =>
      readProgramCardLineup(
        { binding: datedLineupFixtureBinding, recipe: datedLineupFixtureRecipe },
        {
          url: datedLineupFixtureUrl,
          format: "html",
          observedAt: "2026-12-09T17:29:19.808Z",
          body,
        },
      ),
    );
    assert.deepEqual(value, ["Zebra", "Antelope"]);
  });

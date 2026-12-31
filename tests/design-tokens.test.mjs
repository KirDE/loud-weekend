import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import postcss from "postcss";
import { surfaces } from "../lib/catalog/official-logo.ts";
import { cssDeclarations } from "./support/source-contracts.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(`${root}/${path}`, "utf8");
const css = read("app/globals.css");
const tokenFile = read("app/tokens.css");
const light = cssDeclarations(tokenFile, ":root");
const dark = cssDeclarations(tokenFile, ':root[data-theme="dark"]');

test("only the token file contains colour values", () => {
  const literal = /#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\(|\b(?:white|black)\b/i;
  const found = [];
  postcss.parse(css).walkDecls((decl) => {
    if (literal.test(decl.value)) found.push(`${decl.source.start.line}: ${decl}`);
  });
  assert.deepEqual(found, []);
});

test("the token file defines every custom property that the site uses", () => {
  const scripts = globSync("{app,components}/**/*.{ts,tsx}", { cwd: root }).map(read).join("\n");
  // next/font and useOversizedBar name the properties that they set in a string.
  const set = [...scripts.matchAll(/"(--[\w-]+)"/g)].map(([, name]) => name);
  const known = new Set([...Object.keys(light), ...set]);
  const used = [...(css + tokenFile + scripts).matchAll(/var\((--[\w-]+)/g)].map(
    ([, name]) => name,
  );
  assert.deepEqual(
    [...new Set(used)].filter((name) => !known.has(name)),
    [],
  );
});

test("a backdrop only uses tokens that are defined on ::backdrop", () => {
  // Older supported browsers do not inherit custom properties from :root there.
  const defined = cssDeclarations(tokenFile, "::backdrop");
  const missing = [];
  postcss.parse(css).walkRules(/::backdrop/, (rule) => {
    for (const [, name] of rule.toString().matchAll(/var\((--[\w-]+)/g)) {
      if (!(name in defined)) missing.push(`${rule.selector}: ${name}`);
    }
  });
  assert.deepEqual(missing, []);
});

test("the dark theme only changes tokens of the light theme", () => {
  assert.deepEqual(
    Object.keys(dark).filter((name) => !(name in light)),
    [],
  );
});

const sixDigits = (hex) => (hex.length === 4 ? hex.replace(/[^#]/g, "$&$&") : hex);

test("the logo check uses the surfaces of both themes", () => {
  const themes = { light: sixDigits(light["--surface"]), dark: sixDigits(dark["--surface"]) };
  assert.deepEqual(surfaces, themes);
});

const luminance = (hex) => {
  const digits = sixDigits(hex);
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const share = parseInt(digits.slice(start, start + 2), 16) / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

for (const [theme, tokens] of Object.entries({ light, dark: { ...light, ...dark } })) {
  test(`common pairs of colours have enough contrast in the ${theme} theme`, () => {
    const colour = (name) => {
      const reference = /^var\((.+)\)$/.exec(tokens[name]);
      return reference ? colour(reference[1]) : tokens[name];
    };
    const texts = [
      "--ink",
      "--muted",
      "--accent-text",
      "--status-success-text",
      "--status-error-text",
    ];
    const pairs = [
      ...["--paper", "--surface", "--soft"].flatMap((back) => texts.map((text) => [text, back])),
      ["--solid", "--acid"],
      ["--action-ink", "--action-bg"],
      ["--muted-on-acid", "--acid"],
      ["--badge-confirmed-text", "--badge-confirmed"],
      ["--badge-warning-text", "--badge-warning"],
    ];
    const rings = [
      ...["--paper", "--surface", "--soft"].map((back) => ["--focus", back]),
      ["--acid", "--solid"],
    ];
    for (const [least, list] of [
      [4.5, pairs],
      [3, rings],
    ])
      for (const [front, back] of list) {
        const [dim, bright] = [front, back]
          .map((name) => luminance(colour(name)))
          .sort((a, b) => a - b);
        const contrast = (bright + 0.05) / (dim + 0.05);
        assert.ok(contrast >= least, `${front} on ${back}: ${contrast.toFixed(2)}`);
      }
  });
}

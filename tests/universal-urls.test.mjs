import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server.js";
import nextConfig from "../next.config.ts";

const sources = globSync(
  "{app,components,lib,public,scripts}/**/*.{ts,tsx,js,mjs,html,json,webmanifest}",
)
  .map((file) => file.replaceAll("\\", "/"))
  .sort();

/** A path that starts with a language: `/de/about/`, `/${locale}/about/` or `"/" + locale + "/about/"`. */
const prefixedPath = new RegExp(
  [
    String.raw`(?<![\w./}\])*-])/(?:en|de|ru)(?=[/"'\`?#]|$)`,
    String.raw`loudweekend\.eu/(?:en|de|ru)\b`,
    String.raw`(?<![\w}])/\$\{\s*(?:\w+\.)?(?:lang|language|locale)\s*\}`,
    String.raw`(?:origin|site|SITE_ORIGIN|base|basePath|appUrl)\}/\$\{\s*(?:lang|language|locale)\s*\}`,
    String.raw`["'\`]/["'\`]\s*\+\s*(?:\w+\.)?(?:lang|language|locale)\b`,
    String.raw`hreflang`,
  ].join("|"),
  "gim",
);
// These two request or refuse the old addresses on purpose.
const checksOldAddresses = ["scripts/check-indexing.mjs", "scripts/test-locale-routes.mjs"];

test("no page, link or address names a language", () => {
  assert.ok(sources.length > 500, `${sources.length} files`);
  const found = sources
    .filter((file) => !checksOldAddresses.includes(file))
    .flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(prefixedPath)].map(([text]) => `${file}: ${text}`),
    );
  assert.deepEqual(found, []);
  for (const example of [
    'href="/de/about/"',
    "`/${locale}/planner/`",
    '"/" + locale + "/planner/"',
    "`${SITE_ORIGIN}/${language}/`",
    "https://loudweekend.eu/ru/",
    '"/en"',
  ])
    assert.match(example, new RegExp(prefixedPath, "im"), example);
});

test("only the preview image has a language in its route", () => {
  const routes = globSync("app/**/{page,route,layout,manifest}.*").map((file) =>
    file.replaceAll("\\", "/"),
  );
  assert.ok(routes.length > 80, `${routes.length} routes`);
  assert.deepEqual(
    routes.filter((file) => /\/(?:\[+(?:\.{3})?(?:lang|language|locale)\]+|en|de|ru)\//.test(file)),
    ["app/api/social/[lang]/[kind]/[...entity]/route.ts"],
  );
});

const site = "https://festival.example.test";
/** The answer of the address rules. Without a rule, the application answers. */
async function follow(path) {
  const response = await unstable_getResponseFromNextConfig({ url: site + path, nextConfig });
  const location = response.headers.get("location");
  assert.equal(response.headers.get("set-cookie"), null, path);
  return location && { status: response.status, target: new URL(location, site).href };
}

test("an address with a language leads to the page without it in one permanent step", async () => {
  for (const [path, target] of [
    ["/", "/"],
    ["", "/"],
    ["/planner/", "/planner/"],
    ["/planner", "/planner/"],
    ["/festivals/synthetic-fest/2027", "/festivals/synthetic-fest/2027/"],
    ["/?country=DE&q=a%2Bb", "/?country=DE&q=a%2Bb"],
    ["/planner/?spotify=connected", "/planner/?spotify=connected"],
    ["/manifest.webmanifest", "/manifest.webmanifest"],
    // Here "de" is a country, not a language.
    ["/countries/de/", "/countries/de/"],
  ])
    for (const language of ["en", "de", "ru"]) {
      const answer = await follow(`/${language}${path}`);
      assert.deepEqual(answer, { status: 308, target: site + target }, `/${language}${path}`);
      assert.equal(await follow(target), null, `${target} is the last step`);
    }
});

test("no redirect leaves the site or affects other addresses", async () => {
  for (const path of ["/en//evil.example/", "/de/%2F%2Fevil.example/", "/ru/%5Cevil.example"]) {
    const answer = await follow(path);
    if (answer) assert.equal(new URL(answer.target).origin, site, path);
  }
  for (const path of ["/", "/english/", "/denmark/", "/countries/de/", "/sw.js", "/api/auth/me/"])
    assert.equal(await follow(path), null, path);
});

import assert from "node:assert/strict";
import { checkIndexing } from "./check-indexing.mjs";
import { spawn } from "node:child_process";
import { LANGUAGE_KEY } from "../lib/language-preference.ts";

const port = 3421;
const origin = `http://127.0.0.1:${port}`;
const server = spawn(
  process.execPath,
  ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
  { stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
server.stdout.on("data", (chunk) => {
  output += chunk;
});
server.stderr.on("data", (chunk) => {
  output += chunk;
});

async function ready() {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      if ((await fetch(`${origin}/`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Next.js did not start:\n${output}`);
}

/** Opens a page like a new visitor whose browser prefers `language`, or who chose it earlier. */
async function open(path, language, chosen) {
  const headers = chosen
    ? { "accept-language": "en", cookie: `${LANGUAGE_KEY}=${language}` }
    : { "accept-language": language };
  const response = await fetch(origin + path, { headers, redirect: "manual" });
  assert.equal(response.status, 200, `${path} in ${language}`);
  assert.match(response.headers.get("cache-control"), /private.*no-store/, path);
  const html = await response.text();
  assert.match(html, new RegExp(`<html lang="${language}"`), path);
  assert.doesNotMatch(html, /hreflang=/i, path);
  assert.doesNotMatch(html, /href="(?:https:\/\/loudweekend\.eu)?\/(?:en|de|ru)\//, path);
  return html;
}

/** Checks all languages at the same time, so an answer for another visitor would show. */
async function checkLanguages(path, expected, inspect = () => {}) {
  const requests = Object.keys(expected).flatMap((language) => [
    [language, false],
    [language, true],
  ]);
  await Promise.all(
    requests.map(async ([language, chosen]) => {
      const html = await open(path, language, chosen);
      assert.ok(html.includes(expected[language]), `${path}: ${language} text is missing`);
      inspect(html, language);
    }),
  );
}
const canonical = (path) => `rel="canonical" href="https://loudweekend.eu${path}"`;

try {
  await ready();
  await checkLanguages(
    "/",
    { en: "Find your next", de: "Finde dein nächstes", ru: "Найди свои следующие" },
    (html) => {
      assert.ok(html.includes(canonical("/")));
      assert.ok(html.includes(`class="brand" href="/"`));
      for (const path of ["/planner/", "/submit/", "/data-quality/", "/about/"])
        assert.ok(html.includes(`href="${path}"`), `home must link to ${path}`);
    },
  );
  await checkLanguages(
    "/data-quality/",
    {
      en: "<h1>Catalogue data quality</h1>",
      de: "<h1>Datenqualität des Katalogs</h1>",
      ru: "<h1>Качество данных каталога</h1>",
    },
    (html) => {
      assert.ok(html.includes(canonical("/data-quality/")));
      assert.ok(
        html.includes("<dd>4<!-- --> / <!-- -->4</dd>"),
        "seeded coverage must match four current records",
      );
    },
  );
  await checkLanguages("/submit/", {
    en: "Submit a festival",
    de: "Festival vorschlagen",
    ru: "Предложить фестиваль",
  });
  await checkLanguages(
    "/planner/",
    {
      en: "<h1>My festival plan</h1>",
      de: "<h1>Mein Festivalplan</h1>",
      ru: "<h1>Мой фестивальный план</h1>",
    },
    (html) => assert.ok(html.includes(canonical("/planner/"))),
  );
  await checkLanguages(
    "/planner/calendar/",
    { en: "Festival calendar", de: "Festivalkalender", ru: "Календарь фестивалей" },
    (html) => assert.ok(html.includes(canonical("/planner/calendar/"))),
  );
  await checkLanguages(
    "/planner/budget/",
    {
      en: "<h1>Trip budgets</h1>",
      de: "<h1>Reisebudgets</h1>",
      ru: "<h1>Бюджеты поездок</h1>",
    },
    (html) => assert.ok(html.includes(canonical("/planner/budget/"))),
  );
  await checkLanguages(
    "/planner/playlist/",
    {
      en: "<h1>My playlist</h1>",
      de: "<h1>Meine Playlist</h1>",
      ru: "<h1>Мой плейлист</h1>",
    },
    (html) => assert.ok(html.includes(canonical("/planner/playlist/"))),
  );
  // The second request reads the page again from a running server.
  for (let attempt = 0; attempt < 2; attempt += 1)
    await checkLanguages(
      "/notifications/",
      { en: "Notification settings", de: "Benachrichtigungen", ru: "Настройки уведомлений" },
      (html) => assert.ok(html.includes(canonical("/notifications/"))),
    );
  await checkLanguages("/artists/sample-artist/", {
    en: "Recent setlists",
    de: "Aktuelle Setlists",
    ru: "Недавние сетлисты",
  });
  await checkLanguages("/artists/second-artist/", {
    en: "Second Artist",
    de: "Second Artist",
    ru: "Second Artist",
  });
  await checkLanguages(
    "/festivals/synthetic-fest/",
    { en: "Germany", de: "Deutschland", ru: "Германия" },
    (html) => assert.ok(html.includes(`href="/artists/sample-artist/"`)),
  );

  // The second address is in old links. Next serves both, and without a body for HEAD.
  for (const path of ["/api/logos/synthetic-fest.png/", "/logos/synthetic-fest.png/"]) {
    const logo = await fetch(origin + path);
    assert.equal(logo.status, 200, path);
    assert.equal(logo.headers.get("content-type"), "image/png");
    const etag = logo.headers.get("etag");
    const unchanged = await fetch(origin + path, { headers: { "if-none-match": etag } });
    assert.equal(unchanged.status, 304, path);
    const head = await fetch(origin + path, { method: "HEAD" });
    assert.deepEqual([head.status, head.headers.get("etag")], [200, etag]);
  }
  assert.equal((await fetch(`${origin}/api/logos/synthetic-fest.png/extra/`)).status, 404);

  const manifest = await fetch(`${origin}/manifest.webmanifest`, {
    headers: { "accept-language": "de" },
  });
  assert.equal((await manifest.json()).start_url, "/");
  const indexing = await checkIndexing(origin);
  console.log(
    `Indexing smoke passed: ${indexing.entries} sitemap URLs, ${indexing.sampled} pages sampled.`,
  );
  console.log("Every page answered in en, de and ru at one address.");
} finally {
  server.kill("SIGTERM");
}

import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { checkIndexing, inspectSitemap, verifyAliasRedirect } from "../scripts/check-indexing.mjs";

const site = "https://loudweekend.eu";
const urls = (...paths) => paths.map((path) => `<url><loc>${site}${path}</loc></url>`).join("");
const fixed = urls("/", "/submit/");
const sitemap = (contents) =>
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${contents}</urlset>`;

test("accepts one address for each page and requires the fixed pages", () => {
  const details = urls("/festivals/synthetic/", "/artists/synthetic/", "/guides/germany/");
  assert.equal(inspectSitemap(sitemap(fixed + details)).size, 5);
  assert.throws(() => inspectSitemap(sitemap(details)), /missing sitemap path: \//);
});

test("rejects language alternates and addresses that name a language", () => {
  const alternate =
    `<url><loc>${site}/browse/</loc><xhtml:link xmlns:xhtml="http://www.w3.org/1999/xhtml" ` +
    `rel="alternate" hreflang="de" href="${site}/browse/"/></url>`;
  assert.throws(
    () => inspectSitemap(sitemap(fixed + alternate)),
    /language alternate on \/browse\//,
  );
  for (const path of ["/de/", "/en/about/", "/ru/festivals/synthetic/2027/", "/fr/guides/germany/"])
    assert.throws(
      () => inspectSitemap(sitemap(fixed + urls(path))),
      /unsupported sitemap path/,
      path,
    );
});

test("rejects routes that the site does not publish", () => {
  for (const path of [
    "/guides/internal/",
    "/guides/germany/draft/",
    "/festivals/synthetic/02027/",
    "/festivals/synthetic/0000/",
    "/festivals/synthetic/2027/draft/",
  ])
    assert.throws(
      () => inspectSitemap(sitemap(fixed + urls(path))),
      /unsupported sitemap path/,
      path,
    );
});

test("does not accept sitemap entries whose namespaces were overridden", () => {
  for (const [tag, replacement, error] of [
    ["<url>", '<url xmlns="">', /invalid url namespace/],
    ["<loc>", '<loc xmlns="">', /invalid loc namespace/],
  ])
    assert.throws(() => inspectSitemap(sitemap(fixed).replace(tag, replacement)), error);
});

test("requires simple text in sitemap URL and last-modified fields", () => {
  for (const [original, replacement, error] of [
    [`<loc>${site}/</loc>`, `<loc><value>${site}/</value></loc>`, /invalid loc content/],
    ["</loc>", "</loc><lastmod><value>2026-01-01</value></lastmod>", /invalid lastmod content/],
  ])
    assert.throws(() => inspectSitemap(sitemap(fixed).replace(original, replacement)), error);
});

test("the HTTP smoke check validates crawl access and indexing directives", async (t) => {
  const paths = [
    "/",
    "/submit/",
    "/festivals/synthetic/",
    "/festivals/synthetic/2027/",
    "/festivals/unsampled/",
    "/artists/synthetic/",
    "/editions/2027/",
    "/guides/germany/",
    "/guides/multi-day/",
    "/archive/",
    "/browse/",
    "/artists/",
    "/countries/",
    "/months/",
    "/announcements/",
    "/about/",
    "/faq/",
    "/countries/de/",
    "/months/07/",
  ];
  // Every path but one of the two festivals and one of the pages about and faq.
  const complete = { entries: 19, sampled: 17 };
  const xml = sitemap(urls(...paths));
  const openRobots = `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`;
  let sitemapBody = xml;
  let robotsBody = openRobots;
  let robotsHeader;
  let robotsMeta = '<meta name="robots" content="index, max-image-preview:none">';
  let language = "en";
  let placeCanonical = (canonical) => ({ head: canonical, body: "" });
  let oldAddress = (path) => [308, path.replace(/^\/(?:en|de|ru)(?=\/)/, "").replace("r?", "r/?")];
  const server = createServer((request, response) => {
    const path = request.url;
    if (path === "/robots.txt") {
      response.writeHead(200, { "content-type": "text/plain" }).end(robotsBody);
    } else if (path === "/sitemap.xml") {
      response.writeHead(200, { "content-type": "application/xml" }).end(sitemapBody);
    } else if (/^\/(?:en|de|ru)\//.test(path)) {
      const [status, location, cookie] = oldAddress(path);
      response.writeHead(status, { location, ...(cookie && { "set-cookie": cookie }) }).end();
    } else if (paths.includes(path)) {
      const changed = path === "/submit/";
      if (changed && robotsHeader) response.setHeader("X-Robots-Tag", robotsHeader);
      const canonical = `<link rel="canonical" href="${site}${path}">`;
      const { head, body } = changed ? placeCanonical(canonical) : { head: canonical, body: "" };
      const navigation =
        path === "/editions/2027/"
          ? '<main class="directoryPage"><a href="/archive/">Festival archive</a></main>'
          : "";
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><html lang="${changed ? language : "en"}">` +
            `<head>${head}${changed ? robotsMeta : ""}</head><body>${navigation}${body}</body></html>`,
        );
    } else {
      response.writeHead(404).end();
    }
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  await t.test("allows pages that only suppress the image preview", async () => {
    assert.deepEqual(await checkIndexing(origin), complete);
  });
  await t.test("rejects unsupported routes even when robots.txt allows them", async () => {
    sitemapBody = xml.replace("</urlset>", `${urls("/planner/")}</urlset>`);
    await assert.rejects(checkIndexing(origin), /unsupported sitemap path: \/planner\//);
    sitemapBody = xml;
  });
  await t.test("requires one canonical link in the head outside inert templates", async () => {
    const previous = placeCanonical;
    for (const place of [
      (canonical) => ({ head: `<template>${canonical}</template>`, body: "" }),
      (canonical) => ({ head: "", body: canonical }),
    ]) {
      placeCanonical = place;
      await assert.rejects(checkIndexing(origin), /expected a single canonical on \/submit\//);
    }
    placeCanonical = (canonical) => ({
      head: `${canonical}<link rel="alternate" hreflang="de" href="${site}/submit/">`,
      body: "",
    });
    await assert.rejects(checkIndexing(origin), /language alternate on \/submit\//);
    placeCanonical = previous;
  });
  await t.test("expects English for a request that names no language", async () => {
    language = "de";
    await assert.rejects(checkIndexing(origin), /document language mismatch on \/submit\//);
    language = "en";
  });
  await t.test("old addresses need one permanent step to the right page", async () => {
    const previous = oldAddress;
    for (const [answer, error] of [
      [(path) => [307, previous(path)[1]], /unexpected answer to \/en\//],
      [(path) => [308, previous(path)[1].replace("/?", "?")], /wrong target of \/en\/planner/],
      [(path) => [308, previous(path)[1].split("?")[0]], /wrong target of \/en\/planner/],
      [(path) => [...previous(path), "loud-weekend-language=en"], /sets no language/],
    ]) {
      oldAddress = answer;
      await assert.rejects(checkIndexing(origin), error);
    }
    oldAddress = previous;
  });
  await t.test("ignores robots directives inside inert templates", async () => {
    const previous = robotsMeta;
    robotsMeta += '<template><meta name="robots" content="noindex"></template>';
    assert.deepEqual(await checkIndexing(origin), complete);
    robotsMeta = previous;
  });
  await t.test("rejects crawler access regressions for sampled public routes", async () => {
    for (const [rules, expected] of [
      ["Disallow: /*", /robots\.txt blocks Googlebot on \/sitemap\.xml/],
      ["Disallow: /festivals/", /robots\.txt blocks Googlebot on \/festivals\/synthetic\//],
      [
        "Allow: /\n\nUser-agent: Bingbot\nDisallow: /submit/",
        /robots\.txt blocks Bingbot on \/submit\//,
      ],
      [
        "Allow: /\n\nUser-agent: OAI-SearchBot\nDisallow: /submit/",
        /robots\.txt blocks OAI-SearchBot on \/submit\//,
      ],
    ]) {
      robotsBody = `User-agent: *\n${rules}\nSitemap: ${site}/sitemap.xml\n`;
      await assert.rejects(checkIndexing(origin), expected);
    }
    robotsBody = openRobots;
  });
  await t.test("rejects robots restrictions on sitemap URLs outside the HTTP sample", async () => {
    robotsBody = `User-agent: *\nDisallow: /festivals/unsampled/\nSitemap: ${site}/sitemap.xml\n`;
    try {
      await assert.rejects(
        checkIndexing(origin),
        /robots\.txt blocks Googlebot on \/festivals\/unsampled\//,
      );
    } finally {
      robotsBody = openRobots;
    }
  });
  await t.test(
    "does not accept a sitemap declaration without the expected default crawler group",
    async () => {
      robotsBody = `Sitemap: ${site}/sitemap.xml\n`;
      await assert.rejects(checkIndexing(origin), /missing default robots.txt group/);
      robotsBody = openRobots;
    },
  );
  await t.test("allows unrelated crawler blocks and more specific public exceptions", async () => {
    robotsBody = [
      "User-agent: *",
      "Disallow: /api/",
      "Disallow: /submit/",
      "Allow: /submit/",
      "",
      "User-agent: ExampleBot",
      "Disallow: /",
      `Sitemap: ${site}/sitemap.xml`,
      "",
    ].join("\n");
    assert.deepEqual(await checkIndexing(origin), complete);
    robotsBody = openRobots;
  });
  await t.test("allows response headers that only suppress image previews", async () => {
    for (const header of [
      "max-image-preview: none",
      "Googlebot: MAX-IMAGE-PREVIEW:none, nofollow",
    ]) {
      robotsHeader = header;
      assert.deepEqual(await checkIndexing(origin), complete);
    }
  });
  await t.test("rejects bare and crawler-scoped HTTP indexing blocks", async () => {
    for (const header of [
      "NOINDEX",
      "googlebot: None",
      ["max-image-preview:none", "bingbot: noindex, nofollow"],
    ]) {
      robotsHeader = header;
      await assert.rejects(checkIndexing(origin), /X-Robots-Tag disallows indexing/);
    }
    robotsHeader = undefined;
  });
  await t.test("rejects mixed-case crawler names and directives", async () => {
    for (const name of ["Robots", "GoogleBot", "BingBot"]) {
      robotsMeta = `<meta name="${name}" content="nofollow, NOINDEX">`;
      await assert.rejects(checkIndexing(origin), /not indexable: \/submit\//);
    }
  });
});

test("migration aliases keep the original path and raw query without adding a redirect hop", () => {
  const path = "/festivals/example/?ref=a%2Bb";
  const target = site + path;
  for (const status of [301, 308]) verifyAliasRedirect(status, target, path);
  for (const status of [302, 307]) {
    assert.throws(() => verifyAliasRedirect(status, target, path), /unexpected alias redirect/);
    verifyAliasRedirect(status, target, path, false);
  }
  assert.throws(() => verifyAliasRedirect(200, target, path, false), /unexpected alias redirect/);
  assert.throws(() => verifyAliasRedirect(301, site, path), /preserve canonical path/);
  assert.throws(
    () => verifyAliasRedirect(301, site + "/festivals/example/", path),
    /preserve canonical path/,
  );
  assert.throws(
    () => verifyAliasRedirect(301, "http://www.loudweekend.eu" + path, path),
    /preserve canonical path/,
  );
});

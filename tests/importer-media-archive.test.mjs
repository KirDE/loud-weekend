import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { diagnoseRecipeReplay, recipeCollectionOutcome } from "../lib/ingestion/recipes/replay.ts";
import {
  prepareRecipeCaptureSet,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const origin = "https://festival.example.test";
const url = origin + "/";
const binding = {
  version: 1,
  bindingId: "media-archive-fixture",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
};
const recipe = {
  version: 1,
  recipeId: "media-archive-fixture",
  revision: 1,
  steps: [
    {
      id: "homepage",
      access: { kind: "entry" },
      format: "html",
      section: "main",
      edition: { kind: "html", selector: "h3" },
      fields: {},
      archiveWatch: {
        kind: "mediaCohort",
        mediaScope: ".media",
        mediaLink: ".poster",
        newsScope: ".news",
        mediaPathPrefix: "/uploads/",
        filenamePrefix: "poster",
        extension: "jpg",
        terminalBrand: { filenamePrefix: "brand-slide-", label: "Archive logo" },
      },
    },
  ],
};

const at = "2026-12-09T17:29:19.808Z";
const expiry = "2026-12-10T17:29:19.808Z";
const acquisition = [
  { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
];
const capture = (body) => ({ url, format: "html", observedAt: at, body });
const confirm = { outcome: "archive", observedYear: 2026, recoveredEventBrace: false };
const firstPoster =
  '<a class="poster" href="/uploads/2026/01/poster26-opening.jpg">Opening act</a>';
const secondPoster = `<a class="poster" href="${origin}/uploads/2026/02/poster26-evening.jpg">Evening act</a>`;
const thirdPoster = '<a class="poster" href="/uploads/2025/12/poster26-finale.jpg">Finale</a>';
const brand = '<a class="poster" href="/uploads/2025/10/brand-slide-1440x700.jpg">Archive logo</a>';
const firstNews = "<h3>Festival 2026 update</h3>";
const lastNews = "<h3>Remembering the lineup</h3>";
const html = `<head><link rel="canonical" href="${url}"></head><body>
  <nav id="menu-item-2060" class="menu-item-2060">Menu</nav>
  <main><section class="media">${firstPoster}${secondPoster}${thirdPoster}${brand}</section>
  <section class="news">${firstNews}${lastNews}</section></main>
</body>`;

function assertObservation(body, expected, spec = recipe) {
  const preview = diagnoseRecipeReplay(binding, spec, [capture(body)]);
  assert.deepEqual(preview.archiveWatch, expected);
  assert.deepEqual(preview.observations, {});
  assert.equal(preview.requiredCollectionComplete, true);
  assert.equal(recipeCollectionOutcome(preview.steps), "success");
}

test("same-origin dated media and the first news heading prove only the older year", () => {
  assertObservation(html, confirm);
  assertObservation(html.replace(brand, ""), confirm);
  const spec = structuredClone(recipe);
  delete spec.steps[0].archiveWatch.terminalBrand;
  assertObservation(html.replace(brand, ""), confirm, spec);
  assertObservation(html, { outcome: "review", reason: "mediaCohortUnproven" }, spec);
  assert.throws(() => validateRecipeDraft(binding, recipe), /offline parity only/);
  spec.steps[0].archiveWatch.terminalBrand = { filenamePrefix: "poster26-brand-", label: "Logo" };
  assert.throws(
    () => diagnoseRecipeReplay(binding, spec, [capture(html)]),
    /distinct filename patterns/,
  );
  assert.throws(() =>
    diagnoseRecipeReplay({ ...binding, documentPaths: ["/", "/new/"] }, recipe, [capture(html)]),
  );
  assert.throws(() =>
    diagnoseRecipeReplay(binding, recipe, [{ ...capture(html), url: origin + "/new/" }]),
  );
});

test("current or future text, scripts, URLs and short-date markers veto a past cohort", () => {
  for (const claim of [
    "<p>Expected edition 2027</p>",
    "<h2>First artists &#50;028</h2>",
    "<h2>New dates 20<strong>27</strong></h2>",
    '<a href="/news/20&#50;8/">New dates</a>',
    '<a href="/media/poster28-announcement.jpg">New artwork</a>',
    '<script type="application/json">{"announcement":"post&#101;r27-teaser"}</script>',
    "<input data-preview=\"Actual news class='2027'\"><p>Site announcement</p>",
  ]) {
    assertObservation(html.replace("</body>", claim + "</body>"), {
      outcome: "review",
      reason: "currentOrFutureMarker",
    });
  }
});

test("active JSON can signal a current or future edition through valid Unicode escapes", () => {
  for (const script of [
    String.raw`<script type="application/json">{"officialNextEdition":"20\u00327"}</script>`,
    String.raw`<script type="application/ld+json">{"poster":"/posters/post\u0065r27-teaser.jpg"}</script>`,
    String.raw`<script type="application/json">{"next":"20\u00327","next":"Old edition"}</script>`,
  ]) {
    assertObservation(html.replace("</body>", script + "</body>"), {
      outcome: "review",
      reason: "currentOrFutureMarker",
    });
  }
  const hidden = String.raw`<template><script type="application/json">{"year":"20\u00327"}</script></template>`;
  assertObservation(html.replace("</body>", hidden + "</body>"), confirm);
  for (const script of [
    '<script type="application/json">{"invalid":}</script>',
    '<script type="application/json">{"large":"' + "x".repeat(64 * 1024) + '"}</script>',
  ]) {
    assertObservation(html.replace("</body>", script + "</body>"), {
      outcome: "review",
      reason: "embeddedEditionUnproven",
    });
  }
});

test("the configured news witness must be the first semantic visible heading", () => {
  const spec = structuredClone(recipe);
  spec.steps[0].edition.selector = ".title-news";
  const styled = html.replaceAll("<h3>", '<h3 class="title-news">');
  assertObservation(styled, confirm, spec);
  for (const heading of [
    '<h3 class="updated-title">New main stage programme</h3>',
    '<div role="heading" aria-level="3">New main stage programme</div>',
  ]) {
    const changed = styled.replace('<section class="news">', '<section class="news">' + heading);
    assertObservation(changed, { outcome: "review", reason: "newsEditionUnproven" }, spec);
  }
  const hidden = '<h3 class="updated-title" hidden>Hidden layout template</h3>';
  assertObservation(
    styled.replace('<section class="news">', '<section class="news">' + hidden),
    confirm,
    spec,
  );
});

test("one incomplete or foreign media witness keeps a healthy review", () => {
  const cases = [
    html.replace(firstPoster, ""),
    html.replace(secondPoster, firstPoster),
    html.replace("poster26-evening", "poster26-opening"),
    html.replace("/2026/01/", "/2026/13/"),
    html.replace("/2025/12/", "/2026/12/").replace("poster26-finale", "poster25-finale"),
    html.replace("poster26-finale", "poster25-finale"),
    html.replace("poster26-evening", "unversioned"),
    html.replace("poster26-opening.jpg", "poster26-opening.jpg?ref=source"),
    html.replace("poster26-opening.jpg", "poster26-opening.jpg#main"),
    html.replace(origin + "/uploads/", "https://foreign.example.test/uploads/"),
    html.replace(origin + "/uploads/", "//foreign.example.test/uploads/"),
    html.replace('class="poster"', 'class="new-media"'),
    html.replace(firstPoster, firstPoster.replace("<a ", "<a hidden ")),
    html.replace(thirdPoster, brand + thirdPoster).replace(brand + "</section>", "</section>"),
    html.replace(brand, brand + brand),
    html.replace("Archive logo", "Unrecognized image"),
    html.replace("brand-slide-1440x700", "unknown-slide-1440x700"),
    html.replace("brand-slide-1440x700", "brand-slide-large"),
    html.replace('rel="canonical"', 'rel="alternate"'),
    html.replace("</head>", '<base href="https://elsewhere.example.test/"></head>'),
  ];
  for (const [index, body] of cases.entries()) {
    assert.notEqual(body, html, String(index));
    assertObservation(body, { outcome: "review", reason: "mediaCohortUnproven" });
  }
});

test("the first scoped news witness cannot be replaced by a later match, and replay checks the seal", () => {
  for (const body of [
    html.replace(firstNews, "<h3>A new undated announcement</h3>" + firstNews),
    html.replace(firstNews, "<h3>Recent editions 2025 and 2026</h3>"),
    html.replace(firstNews, "<h3 hidden>Festival 2026 update</h3>"),
    html.replace(lastNews, ""),
    html.replace(lastNews, "<p>Remembering the lineup</p>"),
  ]) {
    assertObservation(body, { outcome: "review", reason: "newsEditionUnproven" });
  }
  const disagreement = html.replace(firstNews, "<h3>Festival 2025 update</h3>");
  assertObservation(disagreement, { outcome: "review", reason: "editionYearsDisagree" });
  for (const [body, observation] of [
    [html, confirm],
    [disagreement, { outcome: "review", reason: "editionYearsDisagree" }],
  ]) {
    const sealed = prepareRecipeCaptureSet(binding, recipe, [capture(body)], expiry, acquisition);
    assert.equal(sealed.manifest.version, 2);
    assert.deepEqual(sealed.manifest.archiveWatch, observation);
    const read = (manifest, digest) =>
      replaySealedRecipe(binding, recipe, digest, manifest, sealed.captures, at);
    assert.deepEqual(read(sealed.manifest, sealed.sha256).preview.archiveWatch, observation);
    const forged = {
      ...sealed.manifest,
      archiveWatch: { outcome: "archive", observedYear: 2025, recoveredEventBrace: false },
    };
    assert.deepEqual(read(forged, sha256Text(JSON.stringify(forged))), { status: "invalid" });
  }
});

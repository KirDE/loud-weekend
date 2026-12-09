import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { diagnoseRecipeReplay, recipeCollectionOutcome } from "../lib/ingestion/recipes/replay.ts";
import {
  prepareRecipeCaptureSet,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";

import {
  artworkPaths,
  recapTitle,
  reviewedRecapFixtureRecipe as recipe,
} from "./support/recipe-reviewed-recap.ts";

const origin = "https://madcoolfestival.es";
const url = origin + "/";
const observedAt = "2026-12-09T17:35:14.363Z";
const expiresAt = "2026-12-10T17:35:14.363Z";
const source = { festivalSlug: "mad-cool", editionYear: 2027, url, strategies: ["manual_review"] };
const binding = {
  version: 1,
  revision: 1,
  bindingId: "reviewed-recap-fixture",
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
};
const acquisition = [
  { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
];
const fixture = await readFile(
  new URL("./fixtures/official-markup/mad-cool-archive-home.html", import.meta.url),
  "utf8",
);
const capture = (body) => ({ url, format: "html", observedAt, body });

test("the reviewed responsive artwork and coherent recap prove only the older edition", () => {
  assert.deepEqual(extractFestivalCandidate(fixture, source, observedAt).warnings, []);
  assert.equal(validateRecipeDraft(binding, recipe).revision, 1);
  const sealed = prepareRecipeCaptureSet(
    binding,
    recipe,
    [capture(fixture)],
    expiresAt,
    acquisition,
  );
  assert.equal(sealed.manifest.version, 2);
  assert.deepEqual(sealed.manifest.archiveWatch, {
    outcome: "archive",
    observedYear: 2026,
    recoveredEventBrace: false,
  });
  const result = replaySealedRecipe(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    sealed.captures,
    observedAt,
  );
  assert.equal(result.status, "replayed");
  assert.deepEqual(result.preview.archiveWatch, sealed.manifest.archiveWatch);
  assert.deepEqual(result.preview.observations, {});
});

test("changed or mismatched recap evidence stays healthy and requires review", () => {
  const additionalNews = [
    "/noticia/new-post",
    "/noticia/new-post?utm_source=homepage",
    "/noticia/new-post#announcement",
  ].map((path) => [
    fixture.replace("</body>", `<a href="${path}">New announcement</a></body>`),
    "newsEditionUnproven",
  ]);
  const cases = [
    [
      fixture.replace(artworkPaths[0], artworkPaths[0].replace(".jpg", "-changed.jpg")),
      "mediaCohortUnproven",
    ],
    [fixture.replace(artworkPaths[0], artworkPaths[1]), "mediaCohortUnproven"],
    [fixture.replace('id="carouselHome"', 'id="carouselHome" hidden'), "mediaCohortUnproven"],
    [
      fixture.replace(
        'id="carouselHome"',
        'id="carouselHome" style="background-image:url(/new.jpg)"',
      ),
      "mediaCohortUnproven",
    ],
    [
      fixture.replaceAll(
        '<img src="https://madcoolfestival.es/2023-app/public/uploads/slider/',
        '<img hidden src="https://madcoolfestival.es/2023-app/public/uploads/slider/',
      ),
      "mediaCohortUnproven",
    ],
    [
      fixture.replace(
        'class="video-yt-container w-100"',
        'class="video-yt-container w-100" style="display:none"',
      ),
      "mediaCohortUnproven",
    ],
    [fixture.replace("</head>", '<base href="https://elsewhere.example/"></head>'), "heroUnproven"],
    [fixture.replace('id="copyCard"', 'id="copyCard" hidden'), "heroUnproven"],
    [fixture.replaceAll("#MadCool2026", "#MadCool2025"), "editionYearsDisagree"],
    [fixture.replace("03·08·2026", "31·02·2026"), "newsEditionUnproven"],
    [fixture.replace("02·07·2026", "04·09·2026"), "newsEditionUnproven"],
    [fixture.replaceAll(recapTitle, "New announcement"), "newsEditionUnproven"],
    [
      fixture.replaceAll("Discover Mad Cool Food Court", "New edition tickets are available now"),
      "newsEditionUnproven",
    ],
    [
      fixture.replace(
        'class="row g--news__column">',
        'class="row g--news__column"><p>New dates soon</p>',
      ),
      "newsEditionUnproven",
    ],
    [
      fixture.replace("03·08·2026</p>", '03·08·2026</p><p aria-hidden="true">New dates soon</p>'),
      "newsEditionUnproven",
    ],
    [
      fixture.replace(
        'class="row g--news__column">',
        'class="row g--news__column"><h4>New headline</h4>',
      ),
      "newsEditionUnproven",
    ],
    [
      fixture.replace("</head>", '<link rel="canonical" href="https://elsewhere.example/"></head>'),
      "heroUnproven",
    ],
    ...additionalNews,
    [
      fixture.replace(
        'class="video-yt-container w-100">',
        'class="video-yt-container w-100">New programme',
      ),
      "mediaCohortUnproven",
    ],
    [
      fixture.replace(
        'class="video-yt-container w-100"',
        'class="video-yt-container w-100" style="background-image:url(/different.jpg)"',
      ),
      "mediaCohortUnproven",
    ],
    [
      fixture.replace(
        `<img src="${origin + artworkPaths[0]}"`,
        `<img data-src="/another.jpg" src="${origin + artworkPaths[0]}"`,
      ),
      "mediaCohortUnproven",
    ],
    [
      fixture.replace(
        'class="video-yt-container w-100">',
        'class="video-yt-container w-100"><input type="image" src="/new.jpg">',
      ),
      "mediaCohortUnproven",
    ],
    [fixture.replace("padding-top: 30px;", "content:url(/new.jpg)"), "mediaCohortUnproven"],
    [
      fixture.replace("padding-top: 30px;", "background-image/**/:url(/new.jpg)"),
      "mediaCohortUnproven",
    ],
    [fixture.replace("</body>", "<p>Programme &#50;027</p></body>"), "currentOrFutureMarker"],
    [
      fixture.replace("</body>", '<img alt="next" src="/new-recap2027.jpg"></body>'),
      "currentOrFutureMarker",
    ],
    [
      fixture.replace(
        "</body>",
        String.raw`<script type="application/json">{"edition":"20\u00327"}</script></body>`,
      ),
      "currentOrFutureMarker",
    ],
  ];
  for (const [body, reason] of cases) {
    assert.notEqual(body, fixture);
    const preview = diagnoseRecipeReplay(binding, recipe, [capture(body)]);
    assert.deepEqual(preview.archiveWatch, { outcome: "review", reason });
    assert.deepEqual(preview.observations, {});
    assert.equal(recipeCollectionOutcome(preview.steps), "success");
  }
});

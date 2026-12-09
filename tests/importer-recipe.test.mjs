import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { compareRecipeCatalogue } from "../lib/ingestion/recipes/catalogue-comparison.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import { reconcileSealedRecipeReview } from "../lib/ingestion/recipes/review-observations.ts";
import { projectRecipeTicketPlan } from "../lib/ingestion/recipes/review-ticket-plan.ts";
import { diagnoseRecipeReplay, replayRecipe } from "../lib/ingestion/recipes/replay.ts";
import { replaySealedRecipe, sealRecipeCaptures } from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";

const origin = "https://festival.example";
const observedAt = "2026-12-01T10:00:00.000Z";
const html = (path, body) => ({ url: origin + path, format: "html", body, observedAt });
const reader = (selector) => ({ kind: "html", selector });
const entry = { kind: "entry" };
const binding = {
  version: 1,
  bindingId: "example-2027",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/edition",
  documentPaths: ["/edition", "/about"],
};
const recipe = {
  version: 1,
  recipeId: "example",
  revision: 1,
  steps: [{ id: "home", access: entry, format: "html", edition: reader("#year"), fields: {} }],
};
const lineupRecipe = structuredClone(recipe);
lineupRecipe.steps[0].fields.lineup = reader(".artist");
const lineup = html("/edition", '<h1 id="year">2027</h1><p class="artist">A &amp; B</p>');

const captureDatedLineup = (body = datedLineupFixtureHtml()) => ({
  url: datedLineupFixtureUrl,
  observedAt,
  format: "html",
  body,
});

test("direct lineup cards retain one sealed edition interval and ordered additive announcements", () => {
  const capture = captureDatedLineup();
  const args = [datedLineupFixtureBinding, datedLineupFixtureRecipe];
  const { manifest, sha256 } = sealRecipeCaptures(...args, [capture], "2026-12-02T00:00:00.000Z");
  const restored = replaySealedRecipe(...args, sha256, manifest, [capture], observedAt);
  assert.equal(restored.status, "replayed");
  assert.equal(restored.preview.requiredCollectionComplete, true);
  const { lineup: observation } = restored.preview.observations;
  assert.deepEqual(observation.value, ["Zebra", "Antelope"]);
  assert.deepEqual(observation.items, [
    { value: "Zebra", matchIndex: 0 },
    { value: "Antelope", matchIndex: 1 },
  ]);
  assert.deepEqual(observation.interval, {
    startDate: "2027-08-20",
    endDate: "2027-08-22",
    cardCount: 2,
    selector: ".uk-padding-small > .el-content > h5",
  });
  assert.deepEqual(observation.evidence, {
    url: datedLineupFixtureUrl,
    observedAt,
    documentSha256: manifest.documents[0].sha256,
    stepId: "artists",
  });
  assert.equal(observation.sectionProof.observedYear, 2027);
  assert.equal(observation.editionProof.valueReader.cardProof, undefined);
  const { batch } = reconcileSealedRecipeReview({
    captureId: sha256,
    attempt: { sourceId: "example-source", editionId: "example-edition" },
    preview: restored.preview,
  });
  assert.deepEqual(
    batch.observations.map(({ kind, assertion, value }) => [kind, assertion, value]),
    [
      [
        "artist",
        "announced",
        {
          billingText: "Zebra",
          identity: { status: "unresolved" },
          billingClaim: "unspecified",
        },
      ],
      [
        "artist",
        "announced",
        {
          billingText: "Antelope",
          identity: { status: "unresolved" },
          billingClaim: "unspecified",
        },
      ],
    ],
  );

  const shifted = captureDatedLineup(
    datedLineupFixtureHtml(
      ["Zebra", "1914", "Antelope"].map((name) => ({ name, date: "13 ● 14 ● 15 August" })),
    ),
  );
  const updated = diagnoseRecipeReplay(...args, [shifted]).observations.lineup;
  assert.deepEqual(updated.value, ["Zebra", "1914", "Antelope"]);
  assert.deepEqual(updated.interval, {
    ...observation.interval,
    startDate: "2027-08-13",
    endDate: "2027-08-15",
    cardCount: 3,
  });
  assert.equal(validateRecipeDraft(...args).revision, datedLineupFixtureRecipe.revision);
});

test("direct lineup cards reject ambiguous document identity, partial bills and inconsistent dates", () => {
  const body = datedLineupFixtureHtml();
  const args = [datedLineupFixtureBinding, datedLineupFixtureRecipe];
  const editionCases = [
    body.replace("Lineup 2027", "Program"),
    body.replace("Lineup 2027", "Lineup 2026"),
    body.replace("Artistes 2027", "Artistes 2026"),
    body.replace("<h1>Promotion</h1>", "<h1>lineup 2026</h1>"),
    body.replace("</title>", "</title><title>Artistes 2027 | Rock The Lakes</title>"),
    body.replace("<h1>Lineup 2027", '<h1 style="opacity: 0%">Lineup 2027'),
    body.replace(/<link rel="canonical"[^>]+>/, ""),
    body.replace(datedLineupFixtureUrl, "https://different.example/artistes-2027/"),
    body.replace(datedLineupFixtureUrl, datedLineupFixtureUrl.slice(0, -1)),
    body.replace("</body>", '<link rel="canonical" href="https://different.example/"></body>'),
    body.replace("</head>", '<base href="https://different.example/"></head>'),
  ];
  const fieldCases = [
    body.replace("20 ● 21 ● 22 August", "13 ● 14 ● 15 August"),
    body.replace("20 ● 21 ● 22 August", "20 ● 22 ● 23 August"),
    body.replace("20 ● 21 ● 22 August", "20 ● 21 ● 22 August 2026"),
    body.replaceAll("20 ● 21 ● 22 August", "28 ● 29 ● 30 February"),
    body.replaceAll("20 ● 21 ● 22 August", "20-21-22 August"),
    body.replace(/<h5>[^<]*<span>[^<]*<\/span><\/h5>/, ""),
    body.replace("</h5>", "</h5><h5>20 ● 21 ● 22 August</h5>"),
    body.replace("<h5>", '<h5 style="opacity: 0%">'),
    body.replace("<h5>", "<div><h5>").replace("</h5>", "</h5></div>"),
    body.replace(
      'class="el-item"><a href="https://artist.example/"',
      'class="off-path"><a href="https://artist.example/"',
    ),
    body.replace("</main>", '<div class="el-item"><h3>Other Act</h3></div></main>'),
    body.replace("Antelope", "zebra"),
    body.replace("Zebra", " "),
    datedLineupFixtureHtml([]),
    datedLineupFixtureHtml(Array.from({ length: 151 }, (_, index) => ({ name: `Act ${index}` }))),
  ];
  for (const [cases, reason] of [
    [editionCases, "editionEvidence"],
    [fieldCases, "fieldEvidence"],
  ]) {
    for (const invalid of cases) {
      assert.notEqual(invalid, body);
      const replay = diagnoseRecipeReplay(...args, [captureDatedLineup(invalid)]);
      assert.equal(replay.requiredCollectionComplete, false);
      assert.equal(replay.steps[0].reason, reason);
      assert.equal(replay.observations.lineup, undefined);
    }
  }
  assert.throws(
    () =>
      diagnoseRecipeReplay(...args, [
        {
          ...captureDatedLineup(),
          url: "https://www.rockthelakes.ch/artistes-2026/",
        },
      ]),
    /Invalid captured document/,
  );
});

test("direct lineup interval configuration stays bounded and old stored recipe digests stay readable", () => {
  for (const invalid of [
    (step) => {
      delete step.section;
    },
    (step) => {
      delete step.edition.yearAffixes;
    },
    (step) => {
      step.required = false;
    },
    (step) => {
      step.fields.headliners = reader("h2");
    },
    (step) => {
      step.lineupCardInterval.groupSelector = "div .bill";
    },
    (step) => {
      step.lineupCardInterval.groupSelector = "a > b > c > d > e";
    },
    (step) => {
      step.lineupCardInterval.cardSelector = ".slot > .card";
    },
    (step) => {
      step.lineupCardInterval.dayCount = 8;
    },
  ]) {
    const invalidRecipe = structuredClone(datedLineupFixtureRecipe);
    invalid(invalidRecipe.steps[0]);
    assert.throws(() => diagnoseRecipeReplay(datedLineupFixtureBinding, invalidRecipe, []));
  }
  assert.throws(
    () =>
      diagnoseRecipeReplay(
        { ...datedLineupFixtureBinding, documentPaths: ["/artistes-2027/", "/other/"] },
        datedLineupFixtureRecipe,
        [],
      ),
    /single authorized entry document/,
  );
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    lineupRecipe,
    [lineup],
    "2026-12-02T00:00:00.000Z",
  );
  assert.equal(
    manifest.pairSha256,
    "f2c19e54d7d55a837c4f14224cadf6772b21d8be1d23cc0989d855bba903d059",
  );
  assert.equal(sha256, "9900351bbb02e82b76af23e897f92a0c5f214d070e13a9d266b9137a1dade914");
  const restored = replaySealedRecipe(
    binding,
    lineupRecipe,
    sha256,
    manifest,
    [lineup],
    observedAt,
  );
  assert.equal(restored.status, "replayed");
  assert.deepEqual(restored.preview.observations.lineup.value, ["A & B"]);
  assert.equal(Object.hasOwn(restored.preview.observations.lineup, "interval"), false);
});

test("sealed explicit headliner evidence is edition-scoped and offline only", () => {
  const draft = structuredClone(lineupRecipe);
  draft.steps[0].section = "#current";
  draft.steps[0].fields.headliners = reader(".featured");
  const official = '<h1 id="year">2027</h1><p class="featured">Featured Act</p>';
  const body =
    '<section id="archive"><p class="featured">Former Act</p></section>' +
    `<section id="current">${official}<p class="artist">Another Act</p></section>`;
  const input = html("/edition", body);
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    draft,
    [input],
    "2026-12-02T00:00:00.000Z",
  );
  const result = replaySealedRecipe(binding, draft, sha256, manifest, [input], observedAt);
  assert.equal(result.status, "replayed");
  const { headliners, lineup: regular } = result.preview.observations;
  assert.deepEqual(headliners.value, ["Featured Act"]);
  assert.deepEqual(regular.value, ["Another Act"]);
  assert.equal(headliners.evidence.documentSha256, manifest.documents[0].sha256);
  assert.deepEqual(headliners.sectionProof, {
    sectionSelector: "#current",
    editionSelector: "#year",
    fieldSelector: ".featured",
    observedYear: 2027,
  });
  const { batch } = reconcileSealedRecipeReview({
    captureId: sha256,
    attempt: { sourceId: "example-source", editionId: "example-edition" },
    preview: result.preview,
  });
  assert.deepEqual(
    batch.observations.map(({ value }) => value.billingText),
    ["Another Act"],
  );
  assert.throws(() => validateRecipeDraft(binding, draft), /offline parity only/);

  for (const invalidBody of [
    body.replace("2027", "2026"),
    body.replace(official, official + official),
    body.replace(official, official.replace('class="featured"', 'class="featured" hidden')),
    body.replace("Featured Act", "<span hidden>Featured Act</span>"),
    body.replace(official, '<h1 id="year">2027</h1>'),
  ]) {
    const invalid = diagnoseRecipeReplay(binding, draft, [html("/edition", invalidBody)]);
    assert.equal(invalid.requiredCollectionComplete, false);
    assert.equal(invalid.observations.headliners, undefined);
  }
  const incomplete = structuredClone(draft);
  incomplete.steps.push({
    id: "about",
    format: "html",
    access: { kind: "link", from: "home", selector: "#next", targetPath: "/about" },
    edition: reader("#year"),
    fields: {},
  });
  const noChild = diagnoseRecipeReplay(binding, incomplete, [
    html("/edition", body + '<a id="next" href="/about">About</a>'),
  ]);
  assert.equal(noChild.steps[0].outcome, "collected");
  assert.equal(noChild.steps[1].reason, "captureUnavailable");
  assert.equal(noChild.observations.headliners, undefined);
});

test("sealed lineup cards require agreeing labels and bounded direct artist paths", () => {
  const draft = structuredClone(lineupRecipe);
  draft.steps[0].fields.lineup = {
    ...reader(".card"),
    cardProof: {
      container: "#grid",
      label: ".caption > span",
      link: "a",
      labelAttribute: "data-name",
      hrefPrefix: "/artists/",
      minCards: 2,
      maxCards: 3,
    },
  };
  const makeCard = (name, slug) =>
    `<div class="card" data-name="${name.toLowerCase()}"><a title="${name}" href="/artists/${slug}/"></a>` +
    `<div class="caption"><span>${name}</span></div></div>`;
  const z = makeCard("Zebra", "zebra");
  const a = makeCard("Antelope", "antelope");
  const grid = `<div id="grid">${z}${a}</div>`;
  const page = (content) => html("/edition", '<h1 id="year">2027</h1>' + content);
  const input = page(grid);
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    draft,
    [input],
    "2026-12-02T00:00:00.000Z",
  );
  const restored = replaySealedRecipe(binding, draft, sha256, manifest, [input], observedAt);
  assert.equal(restored.status, "replayed");
  assert.deepEqual(restored.preview.observations.lineup.value, ["Zebra", "Antelope"]);
  assert.deepEqual(
    restored.preview.observations.lineup.editionProof.valueReader,
    draft.steps[0].fields.lineup,
  );
  for (const invalid of [
    grid.replace('data-name="zebra"', 'data-name="other"'),
    grid.replace('title="Zebra"', 'title="Other"'),
    grid.replace("/artists/zebra/", "https://festival.example/artists/zebra/"),
    grid.replace("/artists/zebra/", "/artists/zebra/?ref=x"),
    grid.replace("/artists/zebra/", "/artists/antelope/"),
    grid.replace("<span>Zebra", "<span hidden>Zebra"),
    grid.replace(a, ""),
    grid.replace(a, z),
    grid + grid,
    '<base href="https://festival.example/">' + grid,
  ]) {
    const preview = diagnoseRecipeReplay(binding, draft, [page(invalid)]);
    assert.equal(preview.steps[0].reason, "fieldEvidence");
    assert.equal(preview.observations.lineup, undefined);
  }
  assert.throws(() => validateRecipeDraft(binding, draft), /offline parity only/);
});

test("offline title proof requires one exact edition and a real consecutive calendar range", () => {
  const draft = structuredClone(lineupRecipe);
  draft.steps[0].edition = {
    ...reader("head > title"),
    datedTitle: { before: "Roster Preview ", dayCount: 3 },
  };
  const page = (title, extra = "") =>
    html(
      "/edition",
      `<head><title>${title}</title>${extra}</head><body><p class="artist">Sample Act</p></body>`,
    );
  const title = "Roster Preview 2027 - June 24-25-26";
  const input = page(title);
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    draft,
    [input],
    "2026-12-02T00:00:00.000Z",
  );
  const restored = replaySealedRecipe(binding, draft, sha256, manifest, [input], observedAt);
  assert.equal(restored.status, "replayed");
  assert.equal(restored.preview.observations.lineup.editionProof.observedYear, 2027);
  assert.deepEqual(
    restored.preview.observations.lineup.editionProof.editionReader,
    draft.steps[0].edition,
  );
  for (const invalid of [
    page(title.replace("2027", "2026")),
    page(title.replace("2027", "2027/2028")),
    page(title.replace("24-25-26", "24-26-27")),
    page(title.replace("24-25-26", "29-30-31")),
    page(title.replace("24-25-26", "24-25")),
    page(title.replace("June", "Jun")),
    page(title + " archive"),
    page(title, `<title>${title}</title>`),
    html("/edition", "<svg><title>Roster Preview 2027 - June 24-25-26</title></svg>"),
  ]) {
    const preview = diagnoseRecipeReplay(binding, draft, [invalid]);
    assert.equal(preview.steps[0].reason, "editionEvidence");
    assert.equal(preview.observations.lineup, undefined);
  }
  assert.throws(() => validateRecipeDraft(binding, draft), /offline parity only/);
});

test("offline replay reads a literal edition heading and scoped lineup titles, but drafts refuse them", () => {
  const scoped = structuredClone(lineupRecipe);
  const step = scoped.steps[0];
  step.section = "#current";
  step.edition = { ...reader("h3"), yearAffixes: { before: "Edition ", after: "er Line-Up!" } };
  step.fields.lineup = { ...reader(".grid > a"), attribute: "title" };
  const body =
    '<section id="archive"><h3>Edition 2026er Line-Up!</h3><a title="Archive"></a></section>' +
    '<section id="current"><h3>Edition 2027er Line-Up!</h3>' +
    '<div class="grid"><a title="A &amp; B">Not the artist</a><a title="Solo"></a></div></section>';
  const capture = (body) => html("/edition", body);
  const input = capture(body);
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    scoped,
    [input],
    "2026-12-02T00:00:00.000Z",
  );
  const restored = replaySealedRecipe(binding, scoped, sha256, manifest, [input], observedAt);
  assert.equal(restored.status, "replayed");
  const { preview } = restored;
  assert.deepEqual(preview.observations.lineup.value, ["A & B", "Solo"]);
  assert.deepEqual(preview.observations.lineup.editionProof.editionReader, step.edition);
  const { batch } = reconcileSealedRecipeReview({
    captureId: sha256,
    attempt: { sourceId: "example-source", editionId: "example-edition" },
    preview,
  });
  assert.equal(batch.observations[0].evidence.valueLocation, "html:.grid > a@title[0]");
  assert.throws(() => validateRecipeDraft(binding, scoped), /offline parity only/);
  const failures = [
    [body.replace("2027er", "2026er"), "editionEvidence"],
    [body.replace("2027er", "2027/2028er"), "editionEvidence"],
    [body.replace("<h3>Edition 2027", "<h3 hidden>Edition 2027"), "editionEvidence"],
    [body.replace('title="Solo"', ""), "fieldEvidence"],
    [body.replace('class="grid"', 'class="grid" aria-hidden="true"'), "fieldEvidence"],
  ];
  for (const [invalidBody, reason] of failures) {
    const result = diagnoseRecipeReplay(binding, scoped, [capture(invalidBody)]);
    assert.equal(result.steps[0].reason, reason);
    assert.equal(result.observations.lineup, undefined);
  }
  delete step.section;
  assert.throws(() => diagnoseRecipeReplay(binding, scoped, [input]), /HTML section scope/);
});

test("offline title replay requires every pinned caption to match both captured asset paths", () => {
  const scoped = structuredClone(lineupRecipe);
  const step = scoped.steps[0];
  step.section = "#current";
  step.fields.lineup = {
    ...reader(".grid > a"),
    attribute: "title",
    assetPins: [{ caption: "A & B", hrefPath: "/assets/full.jpg", imagePath: "/assets/thumb.jpg" }],
  };
  const tile = '<a title="A &amp; B" href="/assets/full.jpg"><img src="/assets/thumb.jpg"></a>';
  const grid = (cards) =>
    `<section id="current"><h1 id="year">2027</h1><div class="grid">${cards}</div></section>`;
  const run = (body) => diagnoseRecipeReplay(binding, scoped, [html("/edition", body)]);
  const body = grid(tile + '<a title="Unpinned Artist"></a>');
  const preview = run(body);
  assert.deepEqual(preview.observations.lineup.value, ["A & B", "Unpinned Artist"]);
  assert.deepEqual(preview.observations.lineup.editionProof.valueReader, step.fields.lineup);
  assert.throws(() => validateRecipeDraft(binding, scoped), /offline parity only/);

  for (const bad of [
    body.replace("full.jpg", "changed-full.jpg").replace("thumb.jpg", "changed-thumb.jpg"),
    body.replace("/assets/thumb.jpg", "https://other.example/assets/thumb.jpg"),
    body.replace("full.jpg", "full.jpg?changed=1"),
    body.replace("<img", "<img hidden"),
    '<base href="https://other.example">' + body,
    grid(tile + tile),
    grid('<a title="Unpinned Artist"></a>') + tile,
    grid(tile.replace("A &amp; B", "A  &amp; B")),
  ]) {
    const failed = run(bad);
    assert.equal(failed.steps[0].reason, "fieldEvidence", bad);
    assert.equal(failed.observations.lineup, undefined);
  }
  assert.deepEqual(
    run(body.replaceAll('"/assets/', `"${origin}/assets/`)).observations.lineup.value,
    ["A & B", "Unpinned Artist"],
  );
  delete step.fields.lineup.attribute;
  assert.throws(() => run(body), /Asset pins require a scoped lineup title reader/);
});

test("sealed offline ordinary-admission proof binds edition, product, stock and discovery", () => {
  const links = { ...binding, documentPaths: ["/edition", "/passes"] };
  const draft = structuredClone(recipe);
  const proof = {
    productSelector: "h3",
    productLabel: "Standard pass",
    stockSelector: ".stock",
    availableText: "On sale",
    soldOutText: "Sold out",
  };
  draft.steps.push({
    id: "passes",
    access: { kind: "link", from: "home", selector: "#passes", targetPath: "/passes" },
    format: "html",
    section: "#standard",
    edition: reader("h2"),
    fields: { ordinaryAdmission: proof },
  });
  const first = html("/edition", '<h1 id="year">2027</h1><a id="passes" href="/passes">Passes</a>');
  const card = (content) =>
    '<section id="standard"><h2>2027</h2><h3>Standard pass</h3>' + content + "</section>";
  const body = card('<p class="stock">On <b>sale</b></p><a href="/checkout">Buy</a>');
  const pass = html("/passes", body);
  const expiry = "2026-12-02T00:00:00.000Z";
  const { manifest, sha256 } = sealRecipeCaptures(links, draft, [first, pass], expiry);
  const restored = replaySealedRecipe(links, draft, sha256, manifest, [first, pass], observedAt);
  assert.equal(restored.status, "replayed");
  const { preview } = restored;
  const stock = preview.observations.ordinaryAdmission;
  assert.equal(stock.value, "available");
  assert.deepEqual(stock.evidence, {
    url: origin + "/passes",
    observedAt,
    stepId: "passes",
    documentSha256: createHash("sha256").update(body).digest("hex"),
  });
  assert.equal(stock.excerpt, "On sale");
  assert.deepEqual(stock.product, { selector: "h3", label: "Standard pass" });
  assert.deepEqual(stock.sectionProof, {
    sectionSelector: "#standard",
    editionSelector: "h2",
    fieldSelector: ".stock",
    observedYear: 2027,
  });
  assert.equal(preview.steps[1].discovery.targetUrl, stock.evidence.url);
  const key = {
    candidateId: "fixture-candidate",
    captureId: "fixture-capture",
    manifestSha256: sha256,
    sourceId: "fixture-source",
    pinId: "fixture-attempt",
  };
  const baseline = {
    version: 4,
    editionId: "fixture-edition",
    year: 2027,
    tickets: { ticketStatus: "UNKNOWN", ticketsUrl: null, provenanceSha256: "f".repeat(64) },
  };
  const plan = projectRecipeTicketPlan(key, baseline, preview);
  assert.equal(plan.status, "planned");
  assert.equal(plan.changed, true);
  assert.equal(plan.before, "UNKNOWN");
  assert.equal(plan.after, "AVAILABLE");
  assert.deepEqual(plan.proof.discovery, preview.steps[1].discovery);
  assert.equal("ticketsUrl" in plan, false);
  assert.deepEqual(
    projectRecipeTicketPlan(key, baseline, preview, structuredClone(plan.intent)),
    plan,
  );
  for (const field of Object.keys(plan.intent)) {
    assert.deepEqual(
      projectRecipeTicketPlan(key, baseline, preview, { ...plan.intent, [field]: "changed" }),
      {
        status: "blocked",
        reason: "intentMismatch",
      },
    );
  }
  assert.deepEqual(
    projectRecipeTicketPlan(
      key,
      { ...baseline, tickets: { ...baseline.tickets, provenanceSha256: "a".repeat(64) } },
      preview,
      plan.intent,
    ),
    { status: "blocked", reason: "intentMismatch" },
  );
  const noChange = projectRecipeTicketPlan(
    key,
    { ...baseline, tickets: { ...baseline.tickets, ticketStatus: "AVAILABLE" } },
    preview,
  );
  assert.equal(noChange.status, "planned");
  assert.equal(noChange.changed, false);
  assert.deepEqual(projectRecipeTicketPlan(key, { ...baseline, year: 2026 }, preview), {
    status: "blocked",
    reason: "ticketEvidenceUnproven",
  });

  const { batch } = reconcileSealedRecipeReview({
    captureId: sha256,
    attempt: { sourceId: "example-source", editionId: "example-edition" },
    preview,
  });
  assert.deepEqual(batch.observations, []);
  assert.throws(() => validateRecipeDraft(links, draft), /offline parity only/);
  const soldOut = html("/passes", card('<p class="stock">Sold out</p>'));
  assert.equal(
    diagnoseRecipeReplay(links, draft, [first, soldOut]).observations.ordinaryAdmission.value,
    "soldOut",
  );
  assert.equal(
    replaySealedRecipe(links, draft, sha256, manifest, [first, soldOut], observedAt).status,
    "invalid",
  );
  const altered = structuredClone(draft);
  altered.steps[1].fields.ordinaryAdmission.availableText = "Now on sale";
  assert.equal(
    replaySealedRecipe(links, altered, sha256, manifest, [first, pass], observedAt).status,
    "invalid",
  );
  for (const bad of [
    body.replace("2027", "2026"),
    body.replace("<h2>", "<h2 hidden>"),
    body.replace("Standard pass", "VIP pass"),
    body.replace("<b>", "<b hidden>"),
    body.replace('class="stock"', 'class="stock" hidden'),
    body.replace("<b>sale</b>", "<script>sale</script>"),
    card('<a href="/checkout">Buy</a>'),
    card('<p class="stock">Not on sale yet</p>'),
    card('<p class="stock">On sale</p><p class="stock">Sold out</p>'),
    card("") + '<aside><p class="stock">On sale</p></aside>',
    body + body,
  ]) {
    const failed = diagnoseRecipeReplay(links, draft, [first, html("/passes", bad)]);
    assert.equal(failed.requiredCollectionComplete, false, bad);
    assert.equal(failed.observations.ordinaryAdmission, undefined, bad);
  }
  const orphan = diagnoseRecipeReplay(links, draft, [
    html("/edition", '<h1 id="year">2027</h1>'),
    pass,
  ]);
  assert.equal(orphan.steps[1].reason, "linkEvidence");
  assert.equal(orphan.observations.ordinaryAdmission, undefined);
  assert.deepEqual(projectRecipeTicketPlan(key, baseline, orphan), {
    status: "blocked",
    reason: "ticketEvidenceUnproven",
  });

  const thirdStep = {
    id: "other",
    access: { kind: "link", from: "home", selector: "#other", targetPath: "/other" },
    format: "html",
    edition: reader("h1"),
    fields: {},
  };
  const partial = diagnoseRecipeReplay(
    { ...links, documentPaths: [...links.documentPaths, "/other"] },
    { ...draft, steps: [...draft.steps, thirdStep] },
    [first, pass],
  );
  assert.equal(partial.steps[1].outcome, "collected");
  assert.equal(partial.requiredCollectionComplete, false);
  assert.equal(partial.observations.ordinaryAdmission, undefined);

  draft.steps[1].required = false;
  assert.throws(
    () => diagnoseRecipeReplay(links, draft, [first, pass]),
    /requires a required HTML step/,
  );
});

const linkedRecipe = structuredClone(recipe);
linkedRecipe.steps.push({
  id: "about",
  access: { kind: "link", from: "home", selector: "#organizer", targetPath: "/about" },
  format: "json",
  edition: { kind: "json", path: ["edition", "year"] },
  fields: { organizerName: { kind: "json", path: ["edition", "organizer"] } },
});
const home = html("/edition", '<h1 id="year">2027</h1><a id="organizer" href="/about">About</a>');
const about = {
  url: origin + "/about",
  format: "json",
  body: JSON.stringify({ edition: { year: 2027, organizer: "Example Organizer" } }),
  observedAt,
};

test("a lineup replay emits pinned revisions, normalized values and document evidence", () => {
  const result = replayRecipe(binding, lineupRecipe, [lineup]);
  assert.equal(result.bindingRevision, 1);
  assert.equal(result.recipeRevision, 1);
  assert.equal(result.editionYear, 2027);
  assert.deepEqual(result.observations.lineup.value, ["A & B"]);
  assert.deepEqual(result.observations.lineup.editionProof, {
    scope: "document",
    observedYear: 2027,
    editionReader: reader("#year"),
    valueReader: reader(".artist"),
  });
  assert.equal(result.observations.lineup.evidence.observedAt, observedAt);
  assert.equal(result.observations.lineup.evidence.url, origin + "/edition");
  assert.match(result.observations.lineup.evidence.documentSha256, /^[a-f0-9]{64}$/);
});

test("lineup proof retains exact normalized match indexes before deduplication", () => {
  const sectionRecipe = structuredClone(lineupRecipe);
  sectionRecipe.steps[0].section = "#current";
  const capture = html(
    "/edition",
    '<section id="archive"><p class="artist">Archive Act</p></section>' +
      '<section id="current"><h1 id="year">2027</h1>' +
      '<p class="artist">A &amp; B</p><p class="artist">Solo</p>' +
      '<p class="artist"> A  &amp;   B </p></section>',
  );
  for (const result of [
    replayRecipe(binding, sectionRecipe, [capture]),
    diagnoseRecipeReplay(binding, sectionRecipe, [capture]),
  ]) {
    const claim = result.observations.lineup;
    assert.equal(claim.editionProof.scope, "htmlSection");
    assert.deepEqual(claim.value, ["A & B", "Solo"]);
    assert.deepEqual(claim.items, [
      { value: "A & B", matchIndex: 0 },
      { value: "Solo", matchIndex: 1 },
      { value: "A & B", matchIndex: 2 },
    ]);
  }
});

test("multi-step replay retains discovery evidence without attributing organizer data to it", () => {
  const result = replayRecipe(binding, linkedRecipe, [about, home]);
  assert.equal(result.observations.organizerName.value, "Example Organizer");
  assert.equal(result.observations.organizerName.evidence.url, about.url);
  assert.deepEqual(
    result.documents.map(({ stepId, url }) => [stepId, url]),
    [
      ["home", home.url],
      ["about", about.url],
    ],
  );
  assert.deepEqual(result.observations.organizerName.evidence, result.documents[1]);
  assert.deepEqual(result.observations.organizerName.editionProof, {
    scope: "document",
    observedYear: 2027,
    editionReader: { kind: "json", path: ["edition", "year"] },
    valueReader: { kind: "json", path: ["edition", "organizer"] },
  });
});

test("JSON-LD uses a bounded explicit path and rejects multiple blocks", () => {
  const jsonLdRecipe = structuredClone(lineupRecipe);
  jsonLdRecipe.steps[0].fields.lineup = { kind: "jsonLd", path: ["performer"] };
  jsonLdRecipe.steps[0].edition = { kind: "jsonLd", path: ["year"] };
  const block = '<script type="application/ld+json">{"year":2027,"performer":["A","B"]}</script>';
  const one = html("/edition", block);
  const { lineup } = replayRecipe(binding, jsonLdRecipe, [one]).observations;
  assert.deepEqual(lineup.value, ["A", "B"]);
  assert.deepEqual(lineup.items, [
    { value: "A", matchIndex: 0 },
    { value: "B", matchIndex: 1 },
  ]);
  assert.deepEqual(lineup.editionProof, {
    scope: "document",
    observedYear: 2027,
    editionReader: { kind: "jsonLd", path: ["year"] },
    valueReader: { kind: "jsonLd", path: ["performer"] },
  });
  assert.throws(
    () => replayRecipe(binding, jsonLdRecipe, [{ ...one, body: one.body + block }]),
    /ambiguous/,
  );
  const archive = html("/edition", '<h1 id="year">2027</h1>' + block.replace("2027", "2026"));
  const rejected = diagnoseRecipeReplay(binding, jsonLdRecipe, [archive]);
  assert.deepEqual(rejected.observations, {});
  assert.equal(rejected.steps[0].reason, "editionEvidence");
});

test("revision changes and rollback can be replayed over identical evidence", () => {
  const modified = { ...lineup, body: lineup.body + '<p class="alternate">Alternate</p>' };
  const next = structuredClone(lineupRecipe);
  next.revision = 2;
  next.steps[0].fields.lineup = reader(".alternate");
  const original = replayRecipe(binding, lineupRecipe, [modified]);
  assert.deepEqual(replayRecipe(binding, next, [modified]).observations.lineup.value, [
    "Alternate",
  ]);
  assert.deepEqual(replayRecipe(binding, lineupRecipe, [modified]), original);
});

test("wrong and ambiguous edition evidence fail closed, including on the discovered document", () => {
  const foreign = { ...about, body: about.body.replace("2027", "2026") };
  assert.throws(() => replayRecipe(binding, linkedRecipe, [home, foreign]), /Wrong edition/);
  const ambiguous = { ...lineup, body: lineup.body + '<b id="year">2027</b>' };
  assert.throws(() => replayRecipe(binding, lineupRecipe, [ambiguous]), /ambiguous/);
});

test("only the exact approved link and captured origin are accepted", () => {
  for (const href of ["https://other.example/about", "/about?x=1", "/archive", "/about#name"]) {
    const changed = { ...home, body: home.body.replace('href="/about"', `href="${href}"`) };
    assert.throws(
      () => replayRecipe(binding, linkedRecipe, [changed, about]),
      /authorized destination/,
    );
  }
  assert.throws(
    () =>
      replayRecipe(binding, linkedRecipe, [home, { ...about, url: "https://other.example/about" }]),
    /Invalid captured document/,
  );
  for (const origin of ["http://festival.example", "https://127.0.0.1", "https://service.local"]) {
    assert.throws(() => replayRecipe({ ...binding, origin }, lineupRecipe, [lineup]));
  }
});

test("documents declaring a base must provide an absolute authorized link", () => {
  const withBase = {
    ...home,
    body: '<base href="/edition">' + home.body,
  };
  assert.throws(
    () => replayRecipe(binding, linkedRecipe, [withBase, about]),
    /explicit document base/,
  );
  const absolute = {
    ...withBase,
    body: withBase.body.replace('href="/about"', `href="${about.url}"`),
  };
  const result = replayRecipe(binding, linkedRecipe, [absolute, about]);
  assert.equal(result.observations.organizerName.evidence.url, about.url);
});

test("unbound and ambiguous navigation is rejected", () => {
  assert.throws(
    () => replayRecipe({ ...binding, documentPaths: ["/edition"] }, linkedRecipe, [home, about]),
    /authorized document/,
  );
  const duplicateLink = { ...home, body: home.body + '<a id="organizer" href="/about">Again</a>' };
  assert.throws(
    () => replayRecipe(binding, linkedRecipe, [duplicateLink, about]),
    /ambiguous document link/,
  );
});

test("unknown operations, unbounded payloads and excessive output are rejected", () => {
  const arbitrary = structuredClone(lineupRecipe);
  arbitrary.steps[0].fields.lineup = reader("main :has(p)");
  assert.throws(() => replayRecipe(binding, arbitrary, [lineup]));
  assert.throws(() =>
    replayRecipe(binding, lineupRecipe, [{ ...lineup, body: "é".repeat(300000) }]),
  );
  const many = { ...lineup, body: lineup.body + '<p class="artist">A</p>'.repeat(150) };
  assert.throws(() => replayRecipe(binding, lineupRecipe, [many]), /Too many field matches/);
});

test("detailed replay retains independent evidence when an optional linked capture is absent", () => {
  const optionalRecipe = structuredClone(linkedRecipe);
  optionalRecipe.steps[0].fields.lineup = reader(".artist");
  optionalRecipe.steps[1].required = false;
  const entryCapture = { ...home, body: home.body + '<p class="artist">A</p>' };
  const diagnostics = diagnoseRecipeReplay(binding, optionalRecipe, [entryCapture]);
  assert.equal(diagnostics.requiredCollectionComplete, true);
  assert.deepEqual(
    diagnostics.steps.map(({ stepId, outcome, required }) => [stepId, outcome, required]),
    [
      ["home", "collected", true],
      ["about", "failed", false],
    ],
  );
  assert.equal(diagnostics.steps[1].reason, "captureUnavailable");
  assert.deepEqual(diagnostics.observations.lineup.value, ["A"]);
  assert.equal(diagnostics.observations.organizerName, undefined);
  assert.throws(
    () => replayRecipe(binding, optionalRecipe, [entryCapture]),
    /Unexpected captured document count/,
  );
  assert.equal(
    diagnoseRecipeReplay(binding, optionalRecipe, [entryCapture, about]).steps[1].outcome,
    "collected",
  );
});

test("detailed replay separates discovery proof from the linked document and its field proof", () => {
  const parentSha256 = createHash("sha256").update(home.body).digest("hex");
  const proof = {
    parentStepId: "home",
    parentDocumentSha256: parentSha256,
    linkSelector: "#organizer",
    linkForm: "rootRelative",
    targetUrl: about.url,
  };
  const collected = diagnoseRecipeReplay(binding, linkedRecipe, [about, home]);
  assert.equal(collected.steps[0].discovery, undefined);
  assert.deepEqual(collected.steps[1].discovery, proof);
  assert.equal(collected.observations.organizerName.evidence.stepId, "about");
  assert.notEqual(collected.observations.organizerName.evidence.documentSha256, parentSha256);

  const missing = diagnoseRecipeReplay(binding, linkedRecipe, [home]);
  assert.equal(missing.steps[1].reason, "captureUnavailable");
  assert.deepEqual(missing.steps[1].discovery, proof);
  assert.equal(missing.observations.organizerName, undefined);

  const rejected = { ...home, body: home.body.replace('href="/about"', 'href="/other"') };
  const mismatch = diagnoseRecipeReplay(binding, linkedRecipe, [rejected, about]);
  assert.equal(mismatch.steps[1].reason, "linkEvidence");
  assert.equal(mismatch.steps[1].discovery, undefined);

  const absolute = { ...home, body: home.body.replace('href="/about"', `href="${about.url}"`) };
  const direct = diagnoseRecipeReplay(binding, linkedRecipe, [absolute, about]);
  assert.equal(direct.steps[1].discovery.linkForm, "absolute");
});

test("rejected discovery identifies the exact parent and failure without returning source links", () => {
  const marker = '<h1 id="year">2027</h1>';
  const goodLink = '<a id="organizer" href="/about">About</a>';
  const cases = [
    ["missingMatch", marker, /Missing or ambiguous document link/],
    ["ambiguousMatch", marker + goodLink + goodLink, /Missing or ambiguous document link/],
    [
      "notAnchor",
      marker + '<span id="organizer">About</span>',
      /Missing or ambiguous document link/,
    ],
    ["differentTarget", marker + '<a id="organizer" href="/withheld-slug">About</a>', /differs/],
    ["explicitBase", '<base href="/withheld-slug/">' + marker + goodLink, /explicit document base/],
  ];
  for (const [kind, body, message] of cases) {
    const parent = html("/edition", body);
    const { manifest, sha256 } = sealRecipeCaptures(
      binding,
      linkedRecipe,
      [parent, about],
      "2026-12-02T10:00:00.000Z",
    );
    const result = replaySealedRecipe(
      binding,
      linkedRecipe,
      sha256,
      manifest,
      [about, parent],
      observedAt,
    );
    assert.equal(result.status, "replayed");
    const { preview } = result;
    assert.equal(preview.requiredCollectionComplete, false);
    assert.deepEqual(preview.steps[1], {
      stepId: "about",
      required: true,
      outcome: "failed",
      reason: "linkEvidence",
      linkFailure: {
        kind,
        parentStepId: "home",
        parentDocumentSha256: createHash("sha256").update(body).digest("hex"),
        linkSelector: "#organizer",
        targetUrl: about.url,
      },
    });
    assert.deepEqual(preview.observations, {});
    assert.deepEqual(
      preview.documents.map(({ stepId }) => stepId),
      ["home"],
    );
    assert.doesNotMatch(JSON.stringify(preview), /withheld-slug/);
    assert.throws(() => replayRecipe(binding, linkedRecipe, [parent, about]), message);
  }
});

test("detailed replay fails closed on wrong-edition ancestors and never uses their descendants", () => {
  const foreign = { ...home, body: home.body.replace("2027", "2026") };
  const diagnostics = diagnoseRecipeReplay(binding, linkedRecipe, [about, foreign]);
  assert.equal(diagnostics.requiredCollectionComplete, false);
  assert.deepEqual(
    diagnostics.steps.map(({ outcome, reason }) => [outcome, reason]),
    [
      ["failed", "editionEvidence"],
      ["notAttempted", "dependencyUnavailable"],
    ],
  );
  assert.deepEqual(diagnostics.observations, {});
  assert.deepEqual(diagnostics.documents, []);
});

test("edition diagnostics distinguish an observed mismatch from unproven evidence", () => {
  for (const [marker, finding] of [
    ['<h1 id="year"> 2026 </h1>', { kind: "yearMismatch", observedYear: 2026 }],
    ['<h1 id="year">sensitive fixture text</h1>', { kind: "unproven" }],
    ['<h1 id="year">2026</h1><h2 id="year">2027</h2>', { kind: "unproven" }],
    ["", { kind: "unproven" }],
  ]) {
    const capture = { ...home, body: home.body.replace('<h1 id="year">2027</h1>', marker) };
    const result = diagnoseRecipeReplay(binding, linkedRecipe, [capture, about]);
    assert.deepEqual(result.steps[0].editionFailure, {
      locator: { scope: "document", reader: reader("#year") },
      expectedYear: 2027,
      evidence: {
        stepId: "home",
        url: home.url,
        observedAt,
        documentSha256: createHash("sha256").update(capture.body).digest("hex"),
      },
      ...finding,
    });
    assert.equal(result.steps[1].reason, "dependencyUnavailable");
    assert.deepEqual(result.observations, {});
    assert.deepEqual(result.documents, []);
    assert.equal(result.requiredCollectionComplete, false);
    assert.ok(!JSON.stringify(result).includes("sensitive fixture text"));
    assert.throws(() => replayRecipe(binding, linkedRecipe, [capture, about]), /evidence/);
  }
});

test("detailed replay identifies the failed reader without retaining partly extracted fields", () => {
  const both = structuredClone(lineupRecipe);
  both.steps[0].fields.organizerName = reader("#missing");
  const diagnostics = diagnoseRecipeReplay(binding, both, [lineup]);
  assert.deepEqual(diagnostics.observations, {});
  assert.deepEqual(diagnostics.documents, []);
  assert.equal(diagnostics.requiredCollectionComplete, false);
  assert.equal(diagnostics.steps[0].reason, "fieldEvidence");
  assert.deepEqual(diagnostics.steps[0].fieldFailure, {
    field: "organizerName",
    reader: reader("#missing"),
    evidence: {
      url: lineup.url,
      stepId: "home",
      observedAt,
      documentSha256: createHash("sha256").update(lineup.body).digest("hex"),
    },
    edition: { scope: "document", observedYear: 2027, reader: reader("#year") },
  });
  assert.throws(() => replayRecipe(binding, both, [lineup]), /Missing or ambiguous field evidence/);
});

test("a field failure does not allow discovery through the failed document", () => {
  const withRequiredField = structuredClone(linkedRecipe);
  withRequiredField.steps[0].fields.lineup = reader(".artist");
  const diagnostics = diagnoseRecipeReplay(binding, withRequiredField, [home, about]);
  assert.equal(diagnostics.steps[0].fieldFailure.field, "lineup");
  assert.equal(diagnostics.steps[1].reason, "dependencyUnavailable");
  assert.equal(diagnostics.steps[1].discovery, undefined);
  assert.deepEqual(diagnostics.documents, []);
  assert.deepEqual(diagnostics.observations, {});
});

test("detailed replay validates the capture envelope even for optional steps", () => {
  const options = structuredClone(linkedRecipe);
  options.steps[1].required = false;
  assert.throws(
    () => diagnoseRecipeReplay(binding, options, [home, { ...about, url: home.url }]),
    /Duplicate/,
  );
  assert.throws(() =>
    diagnoseRecipeReplay(binding, options, [
      home,
      { ...about, url: "https://other.example/about" },
    ]),
  );
  assert.throws(() =>
    diagnoseRecipeReplay(binding, options, [home, { ...about, body: "a".repeat(512 * 1024 + 1) }]),
  );
  options.steps[0].required = false;
  assert.throws(() => diagnoseRecipeReplay(binding, options, [home, about]));
});

test("failed required discovery leaves independent evidence but never certifies required collection", () => {
  const withLineup = structuredClone(linkedRecipe);
  withLineup.steps[0].fields.lineup = reader(".artist");
  const noLink = { ...lineup };
  const diagnostics = diagnoseRecipeReplay(binding, withLineup, [about, noLink]);
  assert.equal(diagnostics.requiredCollectionComplete, false);
  assert.equal(diagnostics.steps[1].reason, "linkEvidence");
  assert.deepEqual(diagnostics.observations.lineup.value, ["A & B"]);
  assert.equal(diagnostics.observations.organizerName, undefined);
  assert.deepEqual(diagnoseRecipeReplay(binding, withLineup, [noLink, about]), diagnostics);
  assert.throws(
    () => replayRecipe(binding, withLineup, [noLink, about]),
    /Missing or ambiguous document link/,
  );
});

const mixedEdition = html(
  "/edition",
  '<section id="archive"><b class="year">2026</b><p class="act">Archived Act</p></section>' +
    '<section id="current"><b class="year">2027</b><div class="roster">' +
    '<p class="act">Current Act</p></div></section>',
);
const scopedRecipe = {
  ...recipe,
  steps: [
    {
      ...recipe.steps[0],
      section: "#current",
      edition: reader(".year"),
      fields: { lineup: reader(".roster > .act") },
    },
  ],
};

test("a mixed-edition page only emits HTML fields relative to the selected edition section", () => {
  const { observations, documents } = replayRecipe(binding, scopedRecipe, [mixedEdition]);
  assert.deepEqual(observations.lineup.value, ["Current Act"]);
  assert.deepEqual(observations.lineup.editionProof, {
    scope: "htmlSection",
    sectionSelector: "#current",
    observedYear: 2027,
    editionReader: reader(".year"),
    valueReader: reader(".roster > .act"),
  });
  assert.deepEqual(observations.lineup.sectionProof, {
    sectionSelector: "#current",
    editionSelector: ".year",
    fieldSelector: ".roster > .act",
    observedYear: 2027,
  });
  assert.deepEqual(observations.lineup.evidence, documents[0]);
  assert.equal(documents[0].sectionProof, undefined);
});

test("scoped year and field selectors cannot borrow evidence from the neighboring edition", () => {
  const crossedField = structuredClone(scopedRecipe);
  crossedField.steps[0].fields.lineup = reader("#archive > .act");
  const crossedYear = structuredClone(scopedRecipe);
  crossedYear.steps[0].edition = reader("#archive > .year");
  const archive = structuredClone(scopedRecipe);
  archive.steps[0].section = "#archive";
  archive.steps[0].fields.lineup = reader(".act");

  for (const [invalid, reason] of [
    [crossedField, "fieldEvidence"],
    [crossedYear, "editionEvidence"],
    [archive, "editionEvidence"],
  ]) {
    assert.throws(() => replayRecipe(binding, invalid, [mixedEdition]), /evidence/);
    const diagnostic = diagnoseRecipeReplay(binding, invalid, [mixedEdition]);
    assert.deepEqual(diagnostic.observations, {});
    assert.equal(diagnostic.steps[0].reason, reason);
    if (reason === "fieldEvidence") {
      assert.equal(diagnostic.steps[0].fieldFailure.field, "lineup");
      assert.deepEqual(diagnostic.steps[0].fieldFailure.edition, {
        scope: "htmlSection",
        sectionSelector: "#current",
        observedYear: 2027,
        reader: reader(".year"),
      });
    } else {
      assert.equal(diagnostic.steps[0].fieldFailure, undefined);
      assert.deepEqual(diagnostic.steps[0].editionFailure.locator, {
        scope: "htmlSection",
        sectionSelector: invalid.steps[0].section,
        reader: invalid.steps[0].edition,
      });
      assert.equal(
        diagnostic.steps[0].editionFailure.observedYear,
        invalid === archive ? 2026 : undefined,
      );
    }
    assert.equal(diagnostic.requiredCollectionComplete, false);
  }
});

test("a missing or non-unique section and a document-wide reader fail closed", () => {
  const duplicate = {
    ...mixedEdition,
    body: mixedEdition.body + '<section id="current"></section>',
  };
  for (const capture of [lineup, duplicate]) {
    assert.throws(() => replayRecipe(binding, scopedRecipe, [capture]), /edition section/);
  }
  const mixedReaders = structuredClone(scopedRecipe);
  mixedReaders.steps[0].fields.lineup = { kind: "jsonLd", path: ["performer"] };
  assert.throws(() => replayRecipe(binding, mixedReaders, [mixedEdition]), /HTML readers/);
});

test("scoped HTML readers do not expand simple selectors into recursive searches", () => {
  const nested = {
    ...mixedEdition,
    body: mixedEdition.body.replace(
      "</div>",
      "</div>" + '<section><p class="act">Nested Archive Act</p></section>',
    ),
  };
  const broadField = structuredClone(scopedRecipe);
  broadField.steps[0].fields.lineup = reader(".act");
  assert.throws(() => replayRecipe(binding, broadField, [nested]), /field evidence/);
  assert.deepEqual(replayRecipe(binding, scopedRecipe, [nested]).observations.lineup.value, [
    "Current Act",
  ]);
});

test("capture evidence survives a UTF-8 round trip without changing the observation", () => {
  const capture = { ...lineup, body: lineup.body.replace("A &amp; B", "Écho 🎶 \uFFFD") };
  const bytes = Buffer.from(capture.body, "utf8");
  const original = replayRecipe(binding, lineupRecipe, [capture]);
  const restored = replayRecipe(binding, lineupRecipe, [
    { ...capture, body: bytes.toString("utf8") },
  ]);
  assert.deepEqual(restored, original);
  assert.deepEqual(original.observations.lineup.value, ["Écho 🎶 \uFFFD"]);
  assert.equal(
    original.documents[0].documentSha256,
    createHash("sha256").update(bytes).digest("hex"),
  );
});

test("capture evidence rejects malformed Unicode instead of hashing different parser input", () => {
  for (const replay of [replayRecipe, diagnoseRecipeReplay]) {
    const badHtml = { ...lineup, body: lineup.body.replace("A &amp; B", "Act \uD800") };
    const badJson = { ...about, body: about.body.replace("Example Organizer", "Organizer \uDC00") };
    assert.throws(() => replay(binding, lineupRecipe, [badHtml]), /Invalid captured document/);
    assert.throws(
      () => replay(binding, linkedRecipe, [home, badJson]),
      /Invalid captured document/,
    );
  }
});

test("sealed replay restores all inputs, including discovery-only pages, without a network capability", (t) => {
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const sealed = sealRecipeCaptures(binding, linkedRecipe, [about, home], expiresAt);
  const stored = JSON.parse(JSON.stringify(sealed.manifest));
  assert.deepEqual(
    stored.documents.map((doc) => doc.url),
    [home.url, about.url],
  );
  assert.equal(
    stored.documents.some((doc) => "body" in doc),
    false,
  );
  assert.deepEqual(sealRecipeCaptures(binding, linkedRecipe, [home, about], expiresAt), sealed);
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("Network is forbidden");
  });
  const result = replaySealedRecipe(
    binding,
    linkedRecipe,
    sealed.sha256,
    stored,
    [about, home],
    observedAt,
  );
  assert.deepEqual(result, {
    status: "replayed",
    preview: diagnoseRecipeReplay(binding, linkedRecipe, [home, about]),
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test("sealed replay reports absent or expired storage without returning partial results", () => {
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const { manifest, sha256 } = sealRecipeCaptures(binding, linkedRecipe, [home, about], expiresAt);
  assert.deepEqual(replaySealedRecipe(binding, linkedRecipe, sha256, null, [], observedAt), {
    status: "unavailable",
    reason: "missingManifest",
  });
  for (const bodies of [[home], [about], []]) {
    assert.deepEqual(
      replaySealedRecipe(binding, linkedRecipe, sha256, manifest, bodies, observedAt),
      { status: "unavailable", reason: "missingDocument" },
    );
  }
  assert.equal(
    replaySealedRecipe(
      binding,
      linkedRecipe,
      sha256,
      manifest,
      [home, about],
      "2026-12-02T09:59:59.999Z",
    ).status,
    "replayed",
  );
  assert.deepEqual(
    replaySealedRecipe(binding, linkedRecipe, sha256, manifest, [home, about], expiresAt),
    { status: "unavailable", reason: "expired" },
  );
});

test("sealed replay rejects changed manifest, recipe and document metadata or bytes", () => {
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const { manifest, sha256 } = sealRecipeCaptures(binding, linkedRecipe, [home, about], expiresAt);
  const changedRecipe = structuredClone(linkedRecipe);
  changedRecipe.steps[1].required = false;
  const changedBinding = { ...binding, revision: 2 };
  for (const [b, r, m] of [
    [binding, linkedRecipe, { ...manifest, expiresAt: "2026-12-03T10:00:00.000Z" }],
    [binding, linkedRecipe, { ...manifest, documents: manifest.documents.slice(1) }],
    [binding, changedRecipe, manifest],
    [changedBinding, linkedRecipe, manifest],
  ]) {
    assert.deepEqual(replaySealedRecipe(b, r, sha256, m, [home, about], observedAt), {
      status: "invalid",
    });
  }
  for (const input of [
    [home, { ...about, body: about.body.replace("Example Organizer", "Different Result!") }],
    [home, { ...about, observedAt: "2026-12-01T10:00:00.001Z" }],
    [home, { ...about, format: "html" }],
    [home, { ...about, url: origin + "/unlisted" }],
    [home, home],
    [home, { ...about, body: "é".repeat(262145) }],
  ]) {
    assert.deepEqual(
      replaySealedRecipe(binding, linkedRecipe, sha256, manifest, input, observedAt),
      { status: "invalid" },
    );
  }
});

test("a sealed malformed parser input remains distinguishable from a missing stored input", () => {
  const bad = { ...about, body: '{"parserInputOnly":' };
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    linkedRecipe,
    [home, bad],
    "2026-12-02T10:00:00.000Z",
  );
  const result = replaySealedRecipe(
    binding,
    linkedRecipe,
    sha256,
    manifest,
    [bad, home],
    observedAt,
  );
  assert.equal(result.status, "replayed");
  assert.equal(result.preview.requiredCollectionComplete, false);
  assert.equal(result.preview.steps[1].reason, "documentFormat");
  const expectedEvidence = {
    stepId: "about",
    url: bad.url,
    observedAt: bad.observedAt,
    documentSha256: createHash("sha256").update(bad.body).digest("hex"),
  };
  assert.deepEqual(result.preview.steps[1].formatFailure, {
    format: "json",
    evidence: expectedEvidence,
  });
  assert.equal(manifest.documents[1].sha256, expectedEvidence.documentSha256);
  assert.deepEqual(
    result.preview.documents.map(({ stepId }) => stepId),
    ["home"],
  );
  assert.deepEqual(result.preview.observations, {});
  assert.doesNotMatch(JSON.stringify(result.preview), /parserInputOnly/);
  assert.throws(() => replayRecipe(binding, linkedRecipe, [bad, home]), /Invalid captured JSON/);
});

test("restore canonicalizes stored object keys but does not invent an unacquired document", () => {
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    linkedRecipe,
    [home],
    "2026-12-02T10:00:00.000Z",
  );
  const reversed = (record) => Object.fromEntries(Object.entries(record).reverse());
  const stored = reversed({ ...manifest, documents: manifest.documents.map(reversed) });
  const result = replaySealedRecipe(
    reversed(binding),
    reversed(linkedRecipe),
    sha256,
    stored,
    [home],
    observedAt,
  );
  assert.equal(result.status, "replayed");
  assert.equal(result.preview.requiredCollectionComplete, false);
  assert.equal(result.preview.steps[1].reason, "captureUnavailable");
  assert.deepEqual(
    replaySealedRecipe(binding, linkedRecipe, sha256, manifest, [home, about], observedAt),
    { status: "invalid" },
  );
  assert.deepEqual(
    replaySealedRecipe(binding, linkedRecipe, sha256, manifest, [home], "2026-12-01T09:59:59.999Z"),
    { status: "invalid" },
  );
});

test("recipe catalogue comparison separates missing facts from exact text agreement", () => {
  const values = {
    lineup: { value: ["Méta Band", "méta band"] },
    organizerName: { value: "Méta Events" },
  };
  const entry = {
    artistId: "artist-id",
    artist: { name: "Me\u0301ta Band", aliases: [" Méta   Band "] },
  };
  const baseline = { version: 2, lineup: [entry, entry], organizerName: " Me\u0301ta  Events " };
  assert.deepEqual(compareRecipeCatalogue(values, baseline), {
    version: 1,
    lineup: {
      status: "compared",
      names: [
        { name: "Méta Band", status: "uniqueInRoster", artistId: "artist-id" },
        { name: "méta band", status: "notInRoster" },
      ],
    },
    organizerName: { status: "sameText" },
  });
  assert.deepEqual(compareRecipeCatalogue(values, { version: 1, organizerName: "Other" }), {
    version: 1,
    lineup: { status: "baselineUnavailable" },
    organizerName: { status: "differentText" },
  });
  assert.deepEqual(
    compareRecipeCatalogue(values, { ...baseline, organizerName: null }).organizerName,
    { status: "baselineUnavailable" },
  );
  assert.deepEqual(compareRecipeCatalogue({}, baseline), {
    version: 1,
    lineup: { status: "notObserved" },
    organizerName: { status: "notObserved" },
  });
});

for (const kind of ["json", "jsonLd"]) {
  for (const { field, token } of [
    { field: "organizerName", token: "1e309" },
    { field: "lineup", token: "[-1e309]" },
  ]) {
    test(`sealed ${kind} rejects numeric overflow for ${field}`, () => {
      const expiry = "2026-12-03T10:00:00.000Z";
      const replayAt = "2026-12-02T10:00:00.000Z";
      const fixture = structuredClone(linkedRecipe);
      const child = fixture.steps[1];
      child.required = false;
      child.format = kind === "json" ? "json" : "html";
      child.edition = { kind, path: ["edition", "year"] };
      child.fields = { [field]: { kind, path: ["edition", "value"] } };
      const replay = (value) => {
        const payload = '{"edition":{"year":2027,"value":' + value + "}}";
        const body =
          kind === "json" ? payload : '<script type="application/ld+json">' + payload + "</script>";
        const document = { ...about, format: child.format, body };
        const { manifest, sha256 } = sealRecipeCaptures(binding, fixture, [home, document], expiry);
        const result = replaySealedRecipe(
          binding,
          fixture,
          sha256,
          manifest,
          [document, home],
          replayAt,
        );
        assert.equal(result.status, "replayed");
        return { result: result.preview, document };
      };
      // A genuine string with the same spelling is not an overflow and remains usable.
      const control = replay(field === "lineup" ? '["-Infinity"]' : '"Infinity"').result;
      assert.equal(control.steps[1].outcome, "collected");
      assert.deepEqual(
        control.observations[field].value,
        field === "lineup" ? ["-Infinity"] : "Infinity",
      );
      const { result, document } = replay(token);
      const context = kind + "/" + field;
      assert.equal(result.steps[1].outcome, "failed", context);
      assert.equal(result.steps[1].reason, "fieldEvidence", context);
      assert.equal(result.steps[1].fieldFailure.field, field, context);
      assert.equal(result.steps[1].fieldFailure.edition.observedYear, 2027, context);
      assert.equal(
        result.steps[1].fieldFailure.evidence.documentSha256,
        createHash("sha256").update(document.body).digest("hex"),
        context,
      );
      assert.equal(result.observations[field], undefined, context);
      assert.equal(result.requiredCollectionComplete, true, context);
    });
  }
}

for (const kind of ["json", "jsonLd"]) {
  for (const field of ["organizerName", "lineup"]) {
    test(`sealed ${kind} validates decoded Unicode scalars for ${field}`, () => {
      const fixture = structuredClone(linkedRecipe);
      const child = fixture.steps[1];
      child.required = false;
      child.format = kind === "json" ? "json" : "html";
      child.edition = { kind, path: ["edition", "year"] };
      child.fields = { [field]: { kind, path: ["edition", "value"] } };
      function replay(value) {
        const token = field === "lineup" ? '["Prior Artist",' + value + "]" : value;
        const payload = '{"edition":{"year":2027,"value":' + token + "}}";
        const body =
          kind === "json" ? payload : '<script type="application/ld+json">' + payload + "</script>";
        assert.equal(body.isWellFormed(), true, "JSON escapes themselves are valid capture bytes");
        const document = { ...about, format: child.format, body };
        const { manifest, sha256 } = sealRecipeCaptures(
          binding,
          fixture,
          [home, document],
          "2026-12-03T10:00:00.000Z",
        );
        const result = replaySealedRecipe(
          binding,
          fixture,
          sha256,
          manifest,
          [document, home],
          "2026-12-02T10:00:00.000Z",
        );
        assert.equal(result.status, "replayed");
        assert.equal(result.preview.requiredCollectionComplete, true);
        return { result: result.preview, digest: createHash("sha256").update(body).digest("hex") };
      }
      const proper = replay(String.raw`"Official \uD834\uDD1E Label"`).result;
      assert.equal(proper.steps[1].outcome, "collected");
      assert.deepEqual(
        proper.observations[field].value,
        field === "lineup" ? ["Prior Artist", "Official 𝄞 Label"] : "Official 𝄞 Label",
      );
      for (const token of [
        String.raw`"Official \uD834 Label"`,
        String.raw`"Official \uDD1E Label"`,
      ]) {
        const { result, digest } = replay(token);
        const step = result.steps[1];
        assert.equal(step.outcome, "failed");
        assert.equal(step.reason, "fieldEvidence");
        assert.equal(step.fieldFailure.field, field);
        assert.equal(step.fieldFailure.edition.observedYear, 2027);
        assert.equal(step.fieldFailure.evidence.documentSha256, digest);
        assert.equal(result.observations[field], undefined);
      }
    });
  }
}

test("recipe review keeps duplicate announcements at their actual section evidence locations", () => {
  const sectionRecipe = structuredClone(lineupRecipe);
  sectionRecipe.steps[0].section = "#current";
  const capture = html(
    "/edition",
    '<section id="archive"><p class="artist">Archive Act</p></section>' +
      '<section id="current"><h1 id="year">2027</h1>' +
      '<p class="artist">Same Act</p><p class="artist">Same Act</p></section>',
  );
  const preview = diagnoseRecipeReplay(binding, sectionRecipe, [capture]);
  const attempt = { sourceId: "source-1", editionId: "edition-1" };
  const reviewed = reconcileSealedRecipeReview({ captureId: "run-1", attempt, preview });
  assert.equal(reviewed.supported.length, 0);
  assert.deepEqual(
    reviewed.review.map(({ reason }) => reason),
    ["artistUnresolved", "artistUnresolved"],
  );
  assert.deepEqual(
    reviewed.batch.observations.map(({ evidence }) => evidence),
    [0, 1].map((index) => ({
      stepId: "home",
      section: "#current",
      valueLocation: `html:.artist[${index}]`,
      editionLocation: "html:#year",
      observedYears: [2027],
    })),
  );
  assert.equal(reviewed.batch.steps[0].capture.documentSha256, preview.documents[0].documentSha256);
});

test("recipe review ties a multistep organizer to its own capture and not a failed optional step", () => {
  const combined = structuredClone(linkedRecipe);
  combined.steps.push({
    id: "acts",
    required: false,
    access: { kind: "link", from: "home", selector: "#lineup", targetPath: "/lineup" },
    format: "html",
    edition: reader("#year"),
    fields: { lineup: reader(".artist") },
  });
  const bound = { ...binding, documentPaths: [...binding.documentPaths, "/lineup"] };
  const linkedHome = { ...home, body: home.body + '<a id="lineup" href="/lineup">Acts</a>' };
  const wrongEdition = html("/lineup", '<h1 id="year">2026</h1><p class="artist">Foreign Act</p>');
  const preview = diagnoseRecipeReplay(bound, combined, [linkedHome, about, wrongEdition]);
  const attempt = { sourceId: "source-1", editionId: "edition-1" };
  const review = reconcileSealedRecipeReview({ captureId: "run-2", attempt, preview });
  assert.equal(review.requiredCollectionComplete, true);
  assert.deepEqual(
    review.batch.steps.map(({ outcome }) => outcome),
    ["collected", "collected", "failed"],
  );
  assert.notEqual(review.batch.steps[0].capture.captureId, review.batch.steps[1].capture.captureId);
  assert.equal(review.batch.steps[1].capture.documentSha256, preview.documents[1].documentSha256);
  assert.deepEqual(review.supported, [
    [
      {
        kind: "organizer",
        value: { name: "Example Organizer" },
        evidence: {
          stepId: "about",
          section: "document",
          valueLocation: 'json:["edition","organizer"]',
          editionLocation: 'json:["edition","year"]',
          observedYears: [2027],
        },
      },
    ],
  ]);
});

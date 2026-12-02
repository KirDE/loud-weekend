import assert from "node:assert/strict";
import { test } from "node:test";
import { replayRecipe } from "../lib/ingestion/recipes/replay.ts";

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
  assert.equal(result.observations.lineup.evidence.observedAt, observedAt);
  assert.equal(result.observations.lineup.evidence.url, origin + "/edition");
  assert.match(result.observations.lineup.evidence.documentSha256, /^[a-f0-9]{64}$/);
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
});

test("JSON-LD uses a bounded explicit path and rejects multiple blocks", () => {
  const jsonLdRecipe = structuredClone(lineupRecipe);
  jsonLdRecipe.steps[0].fields.lineup = { kind: "jsonLd", path: ["performer"] };
  const block = '<script type="application/ld+json">{"performer":["A","B"]}</script>';
  const one = html("/edition", '<h1 id="year">2027</h1>' + block);
  assert.deepEqual(replayRecipe(binding, jsonLdRecipe, [one]).observations.lineup.value, [
    "A",
    "B",
  ]);
  assert.throws(
    () => replayRecipe(binding, jsonLdRecipe, [{ ...one, body: one.body + block }]),
    /ambiguous/,
  );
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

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
  archiveFixtureBinding,
  archiveFixtureBodies,
  archiveFixtureRecipe,
} from "./support/recipe-archive-watch.ts";

const origin = "https://full-force.de";
const binding = archiveFixtureBinding(origin);
const url = origin + "/";
const at = "2026-12-09T15:00:00.000Z";
const expiry = "2026-12-10T15:00:00.000Z";
const [german, english] = await Promise.all(
  ["home", "english"].map((name) => readFile(archiveFixtureBodies(name), "utf8")),
);
const capture = (body) => ({ url, format: "html", observedAt: at, body });
const acquisition = [
  { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
];
const source = {
  festivalSlug: "full-force",
  url,
  editionYear: 2027,
  strategies: ["manual_review"],
  enabled: true,
};

test("the retained archive locales and coherent recent rollover prove only the older year", () => {
  for (const [body, observedYear, recoveredEventBrace] of [
    [german, 2024, false],
    [english, 2024, true],
    [german.replaceAll("2024", "2026"), 2026, false],
  ]) {
    assert.deepEqual(extractFestivalCandidate(body, source, at).warnings, []);
    const sealed = prepareRecipeCaptureSet(
      binding,
      archiveFixtureRecipe,
      [capture(body)],
      expiry,
      acquisition,
    );
    assert.equal(sealed.manifest.version, 2);
    assert.deepEqual(sealed.manifest.archiveWatch, {
      outcome: "archive",
      observedYear,
      recoveredEventBrace,
    });
    const replay = replaySealedRecipe(
      binding,
      archiveFixtureRecipe,
      sealed.sha256,
      sealed.manifest,
      sealed.captures,
      at,
    );
    assert.equal(replay.status, "replayed");
    assert.deepEqual(replay.preview.archiveWatch, sealed.manifest.archiveWatch);
    assert.deepEqual(replay.preview.observations, {});
    assert.equal(recipeCollectionOutcome(replay.preview.steps), "success");
  }
});

test("new, changed, foreign or broken homepage markers keep healthy manual review", () => {
  for (const body of [
    german.replaceAll("2024", "2027"),
    german.replaceAll("2024", "2028"),
    german.replace("21. - 23. Juni 2024", "21. - 23. Juni 2025"),
    german.replace('id="__NEXT_DATA__"', 'id="unknown"'),
    german.replace('"published": true', '"published": false'),
    german.replace('"name": "FULL FORCE Festival"', '"name": "Foreign Festival"'),
    german.replace("Ferropolis, Germany", "Another site"),
    german.replace('"startDate": "2024', '"startDate": "2025'),
    german.replace(
      '"route_identifier": "fullforce2024"',
      '"route_identifier": "fullforce2024", "next": "2028"',
    ),
    german.replace("</body>", "<p>21. - 23. Juni 2024</p><p>Ferropolis, Germany</p></body>"),
    english.replace('"name": "FULL FORCE Festival",', '"name":'),
    "<main>Current page has a new layout</main>",
  ]) {
    const replay = diagnoseRecipeReplay(binding, archiveFixtureRecipe, [capture(body)]);
    assert.equal(replay.archiveWatch.outcome, "review");
    assert.equal(recipeCollectionOutcome(replay.steps), "success");
    assert.deepEqual(replay.observations, {});
  }
});

test("exact direct authorization and event-brace recovery are immutable and opt in", () => {
  assert.equal(validateRecipeDraft(binding, archiveFixtureRecipe).revision, 1);
  assert.throws(() =>
    diagnoseRecipeReplay(binding, archiveFixtureRecipe, [
      { ...capture(german), url: origin + "/elsewhere" },
    ]),
  );
  assert.throws(() =>
    validateRecipeDraft({ ...binding, documentPaths: ["/", "/en/"] }, archiveFixtureRecipe),
  );
  const noRepair = structuredClone(archiveFixtureRecipe);
  delete noRepair.steps[0].archiveWatch.recoverMissingEventBrace;
  const replay = diagnoseRecipeReplay(binding, noRepair, [capture(english)]);
  assert.deepEqual(replay.archiveWatch, { outcome: "review", reason: "structuredEditionUnproven" });
  const tampered = structuredClone(archiveFixtureRecipe);
  tampered.steps[0].fields.organizerName = { kind: "html", selector: "p" };
  assert.throws(() => validateRecipeDraft(binding, tampered));
});

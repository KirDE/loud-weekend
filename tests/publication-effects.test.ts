import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import type { PublicationEffects } from "../lib/catalog/publication-effects.ts";

test("a writer cannot leave out an effect or its reason", () => {
  const none = { none: "Fixture reason" };
  const state = (effects: PublicationEffects) => effects;
  state({ sourceNote: none, sourceClock: none, festivalAlert: none, playlist: none });
  // `npm run typecheck` fails when one of these errors is gone.
  // @ts-expect-error The source note is missing.
  state({ sourceClock: none, festivalAlert: none, playlist: none });
  // @ts-expect-error The source clock is missing.
  state({ sourceNote: none, festivalAlert: none, playlist: none });
  // @ts-expect-error The festival alert is missing.
  state({ sourceNote: none, sourceClock: none, playlist: none });
  // @ts-expect-error The playlist is missing.
  state({ sourceNote: none, sourceClock: none, festivalAlert: none });
  // @ts-expect-error The reason is missing.
  state({ sourceNote: none, sourceClock: none, festivalAlert: none, playlist: {} });
});

test("only the shared module creates a publication", () => {
  // The delegate, a nested write through a relation of the receipt, and SQL.
  const creation = new RegExp(
    [
      String.raw`\bcatalogPublication\s*\.\s*(?:select\([^)]*\)\s*\.\s*)?(?:create|upsert)`,
      String.raw`\bpublication:\s*\{\s*(?:create|connectOrCreate)\b`,
      String.raw`\bINSERT\s+INTO\s+(?:"?public"?\.)?"CatalogPublication"`,
    ].join("|"),
    "i",
  );
  const writers = globSync("{app,components,lib,scripts}/**/*.{ts,tsx,js,mjs,py,sh,sql}").filter(
    (file) => creation.test(readFileSync(file, "utf8")),
  );
  assert.deepEqual(writers, ["lib/catalog/publication-effects.ts"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { legalNotices } from "../lib/legal-notices.ts";

test("legal publication requires nonblank text and all locales", () => {
  const valid = { impressum: ["Fixture"], privacy: [{ heading: "Fixture", paragraphs: ["Text"] }] };
  assert.deepEqual(legalNotices(JSON.stringify({ en: valid, de: valid, ru: valid })), {
    en: valid,
    de: valid,
    ru: valid,
  });
  assert.equal(legalNotices(JSON.stringify({ en: valid, de: valid })), null);
  const blank = { ...valid, impressum: ["   "] };
  assert.equal(legalNotices(JSON.stringify({ en: valid, de: valid, ru: blank })), null);
  assert.equal(legalNotices("{broken"), null);
  assert.equal(legalNotices(""), null);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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

test("the three-language draft survives the release environment encoding", () => {
  const draft = readFileSync(new URL("../docs/legal-notices-draft.json", import.meta.url), "utf8");
  const previous = process.env.LEGAL_NOTICES_JSON_B64;
  process.env.LEGAL_NOTICES_JSON_B64 = Buffer.from(draft).toString("base64");
  try {
    assert.deepEqual(legalNotices(), JSON.parse(draft));
  } finally {
    if (previous === undefined) delete process.env.LEGAL_NOTICES_JSON_B64;
    else process.env.LEGAL_NOTICES_JSON_B64 = previous;
  }
});

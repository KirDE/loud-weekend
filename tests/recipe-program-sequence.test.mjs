import assert from "node:assert/strict";
import test from "node:test";
import {
  runRecipeProgram,
  runPageSequenceProgram,
} from "../lib/ingestion/recipe-program/runner.ts";

const source = `function parse({documents}) {
  return {pages:documents.map(({stepId,url,body})=>[stepId,url,body.length])};
}`;
const page = (i) => ({
  stepId: i ? "page-" + i : "entry",
  url: "https://source.example.test/" + i,
  format: "html",
  observedAt: new Date(1700000000000 + i).toISOString(),
  body: "<article>🎵</article>",
});
const pages = Array.from({ length: 9 }, (_, i) => page(i));
const run = (documents) => runPageSequenceProgram(source, { editionYear: 2027, documents });
const invalid = { status: "failed", reason: "invalidInput" };

test("ordered page sequences preserve all real documents without changing ordinary program inputs", async () => {
  assert.deepEqual(
    await runRecipeProgram(source, { editionYear: 2027, documents: pages }),
    invalid,
  );
  assert.deepEqual(await run(pages), {
    status: "parsed",
    value: { pages: pages.map(({ stepId, url, body }) => [stepId, url, body.length]) },
  });
});

test("page sequences reject ambiguous page identities, order, and excess bytes", async () => {
  for (const change of [
    { url: pages[0].url },
    { stepId: "entry" },
    { stepId: "page-9" },
    { observedAt: "2022-01-01T00:00:00.000Z" },
    { body: "" },
    { body: "\ud800" },
    { body: "é".repeat(262145) },
    { format: "text" },
    { url: "https://another.example.test/post/" },
    { url: "https://source.example.test/1#clip" },
  ])
    assert.deepEqual(await run([page(0), { ...page(1), ...change }]), invalid);
  assert.deepEqual(await run(Array.from({ length: 97 }, (_, i) => page(i))), invalid);
  const full = pages.slice(0, 3).map((doc) => ({ ...doc, body: "é".repeat(262144) }));
  assert.deepEqual(await run([...full, page(3)]), invalid);
  assert.equal((await run(full)).status, "parsed");
});

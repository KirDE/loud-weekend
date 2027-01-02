import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runRecipeProgram } from "../lib/ingestion/recipe-program/runner.ts";
import { runStoredRecipeVerification } from "../lib/ingestion/recipe-program/stored-verification.ts";
import { admission, editionYear, entry, localProof } from "./support/role-proof.ts";

const failed = (reason) => ({ status: "failed", reason });

test("stored role executions authenticate the sealed capture and well-defined common interval", async () => {
  const documents = [entry, admission];
  const verificationExecution = "perDocument";
  const run = (change = "") =>
    runStoredRecipeVerification(
      {
        verification:
          localProof +
          `function parse(input) { const result=build(input); ${change} return result; }`,
        verificationExecution,
      },
      { editionYear, documents },
    );
  const healthy = await run();
  assert.equal(healthy.status, "parsed");
  assert.deepEqual(
    healthy.value.documents,
    documents.map(({ stepId: role, url, observedAt }) => ({
      role,
      url,
      observedAt,
    })),
  );
  assert.deepEqual(
    healthy.value.claims.map(({ field }) => field),
    ["startDate", "endDate", "ticketsUrl", "ticketStatus"],
  );
  assert(!("interval" in healthy.value));
  for (const change of [
    'if(input.documents[0].stepId !== "entry") result.documents[0].role="entry";',
    'result.documents[0].url="https://example.test/other/";',
    'result.documents[0].observedAt="2026-12-09T14:00:10.000Z";',
    "result.editionYear=2028;",
    'if(input.documents[0].stepId !== "entry") result.claims[0].role="entry";',
    'if(input.documents[0].stepId !== "entry") result.interval=null;',
    'if(input.documents[0].stepId !== "entry") result.artistListMode="additive";',
  ]) {
    assert.deepEqual(await run(change), failed("invalidOutput"), change);
  }
  for (const change of [
    'if(input.documents[0].stepId !== "entry") {result.claims=[];result.interval=null;}',
    'if(input.documents[0].stepId !== "entry") result.interval.endDate="2027-06-06";',
  ]) {
    const warning = await run(change);
    assert.equal(warning.status, "parsed");
    assert.equal(warning.value.claims.length, 2);
  }
  assert.deepEqual(
    await runRecipeProgram(
      localProof + "function parse(input){return build(input)}",
      { editionYear, documents: [entry] },
      performance.now() - 1,
    ),
    failed("resourceLimit"),
  );
});

import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { verifyProgramLineupEvidence } from "../lib/ingestion/recipe-program/evidence.ts";
import { replayReviewedPageRepair } from "../lib/ingestion/recipe-program/repair-proposal.ts";
import { jsonDigest } from "../lib/ingestion/recipes/json-digest.ts";
import { programReviewPreview } from "../lib/ingestion/recipes/program-review-preview.ts";
import { withinCpuBudget } from "./support/cpu-budget.ts";

const sourceUrl = "https://festival.example.test/edition/";
const observedAt = "2026-12-09T14:00:00.000Z";
const editionYear = 2027;
const startDate = "2027-08-07";
const endDate = "2027-08-08";
const note = "More artists will be announced.";
const rangeText = "07. & 08. August 2027";
const authority = {
  sourceUrl,
  editionYear,
  festivalSlug: "forest-festival",
  allowedFields: ["lineup"],
  artistPathPrefix: "/artists/",
  continuationText: note,
};
const document = {
  stepId: "entry",
  url: sourceUrl,
  format: "html",
  observedAt,
  body: `
    <!doctype html>
    <html><head><link rel="canonical" href="${sourceUrl}"></head>
      <body>
        <p class="dates">07. &amp; 08. August 2027 — North Park</p>
        <p class="dates" style="opacity:.0%">02. &amp; 03. August 2026</p>
        <section class="bill">
          <h2 class="heading">Lineup 2027</h2>
          <a href="/artists/opening-act"><span>OPENING</span><br>ACT</a>
          <a href="https://festival.example.test/artists/quiet-echo/">Quiet <i>Echo</i></a>
          <a href="/artists/future-act" hidden>Unpublished Act</a>
          <a href="/info">Venue information</a>
          <p class="continuation">${note}</p>
        </section>
      </body>
    </html>
  `,
};
const proof = {
  document: "entry",
  scope: ".bill",
  heading: { selector: ".heading", text: "Lineup 2027" },
  continuation: { selector: ".continuation", text: note },
  interval: { startDate, endDate, selector: ".dates", cardCount: 2, rangeText },
  items: [
    {
      href: "/artists/opening-act",
      url: "https://festival.example.test/artists/opening-act",
      value: "OPENING ACT",
    },
    {
      href: "https://festival.example.test/artists/quiet-echo/",
      url: "https://festival.example.test/artists/quiet-echo/",
      value: "Quiet Echo",
    },
  ],
};
const candidate = {
  schemaVersion: 1,
  festivalSlug: authority.festivalSlug,
  sourceUrl,
  fetchedAt: observedAt,
  startDate,
  endDate,
  lineup: ["Opening Act", "Quiet Echo"],
  artistListMode: "additive",
  lineupScope: "announcement",
  evidence: ["startDate", "endDate", "lineup"].map((field) => ({ field, sourceUrl, observedAt })),
  warnings: [],
  observedEditionYears: [editionYear],
};
const output = { candidate, sourceProof: proof };
const blocked = (reason) => ({ status: "blocked", reason });
const verify = (value = output, capture = document, scope = authority) =>
  verifyProgramLineupEvidence(value, capture, scope);
const replace = (before, after) => {
  assert.ok(document.body.includes(before));
  return { ...document, body: document.body.replace(before, after) };
};

const binding = {
  bindingId: "fixture-binding",
  revision: 3,
  editionYear,
  origin: new URL(sourceUrl).origin,
  entryPath: "/edition/",
  documentPaths: ["/edition/"],
};

function repairSnapshot() {
  const { stepId: _stepId, ...capture } = document;
  const baseline = { startDate, endDate };
  const source = `function parse(input) {
    const body = input.documents[0].body;
    return body.includes("Lineup 2027") ? ${JSON.stringify(output)} : {};
  }`;
  const limit = { status: "failed", reason: "resourceLimit" };
  return {
    authority,
    baseline,
    metadata: { reason: limit.reason, healthy: {} },
    draft: { binding, recipe: { source } },
    replacement: { binding, recipe: { source: source.replace("Lineup 2027", "Lineup ") } },
    failed: {
      baseline,
      captures: [{ ...capture, body: capture.body + "<!-- new layout -->" }],
      programResult: limit,
      programOutcome: limit,
    },
    healthy: { baseline, captures: [capture], programResult: { status: "parsed", value: output } },
  };
}

test("a sealed resource limit need not recur for a verified replacement on both captures", async () => {
  const snapshot = repairSnapshot();
  // Only the control had a verifier result when the worker ran.
  const verification = 'function parse() { return {status:"confirmed"}; }';
  snapshot.draft.recipe.verification = verification;
  snapshot.replacement.recipe.verification = verification;
  snapshot.healthy.verificationResult = { status: "parsed", value: { status: "confirmed" } };
  const replay = await replayReviewedPageRepair(snapshot);
  assert.equal(replay.status, "verified", replay.reason);
  assert.deepEqual(replay.newFailed, snapshot.healthy.programResult);
  assert.equal(snapshot.failed.programResult.reason, "resourceLimit");

  snapshot.replacement.recipe.source = `function parse(input) {
    if (input.documents[0].body.includes("new layout")) return {};
    return ${JSON.stringify(output)};
  }`;
  assert.deepEqual(await replayReviewedPageRepair(snapshot), blocked("replacementUnproven"));
});

test("a different execution error on either original capture still stops replay", async () => {
  for (const [condition, reason] of [
    ["true", "failedReplayOutputChanged"],
    ['!body.includes("new layout")', "healthyReplayFailed"],
  ]) {
    const snapshot = repairSnapshot();
    snapshot.draft.recipe.source = snapshot.draft.recipe.source.replace(
      "return body",
      `if (${condition}) throw new Error("private detail"); return body`,
    );
    assert.deepEqual(await replayReviewedPageRepair(snapshot), {
      ...blocked(reason),
      failure: "executionFailed",
    });
  }
});

test("a transient limit never waives failed proof, worker control or selection digest checks", async () => {
  const snapshot = repairSnapshot();
  const changed = { status: "parsed", value: {} };
  const { failed, healthy } = snapshot;
  const error = { status: "failed", reason: "executionFailed" };
  for (const [changes, reason] of [
    [
      {
        metadata: { reason: error.reason },
        failed: { ...failed, programResult: error, programOutcome: error },
      },
      "failedReplayOutputChanged",
    ],
    [{ metadata: { reason: "executionFailed" } }, "failedReplayOutputChanged"],
    [{ failed: { ...failed, programResult: changed } }, "failedReplayOutputChanged"],
    [{ failed: { ...failed, verificationResult: changed } }, "failedReplayVerificationChanged"],
    [{ healthy: { ...healthy, programResult: changed } }, "healthyReplayOutputChanged"],
    [{ healthy: { ...healthy, verificationResult: changed } }, "healthyReplayVerificationChanged"],
    [
      { healthy: { captures: healthy.captures, outputSha256: jsonDigest({}) } },
      "selectionReplayOutputChanged",
    ],
  ]) {
    assert.deepEqual(await replayReviewedPageRepair({ ...snapshot, ...changes }), blocked(reason));
  }
});

test("a bounded proposal preserves exact capture provenance, visible billing and source order", () => {
  const result = verify();
  assert.equal(result.status, "verified");
  assert.deepEqual(result.observation, {
    value: ["OPENING ACT", "Quiet Echo"],
    items: [
      { value: "OPENING ACT", matchIndex: 0 },
      { value: "Quiet Echo", matchIndex: 1 },
    ],
    evidence: {
      url: sourceUrl,
      observedAt,
      stepId: "entry",
      documentSha256: createHash("sha256").update(document.body).digest("hex"),
    },
    editionProof: {
      scope: "htmlSection",
      sectionSelector: proof.scope,
      editionReader: { kind: "html", selector: proof.heading.selector },
      valueReader: { kind: "html", selector: "a" },
      observedYear: editionYear,
    },
    sectionProof: {
      sectionSelector: proof.scope,
      editionSelector: proof.heading.selector,
      fieldSelector: "a",
      observedYear: editionYear,
    },
    interval: { startDate, endDate, cardCount: 2, selector: proof.interval.selector },
    scopedLinks: { scope: proof.scope, continuation: proof.continuation, items: proof.items },
  });
});

test("the protected program projection retains only the verified lineup and source evidence", () => {
  const { stepId: _stepId, ...capture } = document;
  const draft = {
    binding,
    recipe: { recipeId: "fixture-recipe", revision: 2 },
  };
  const proposed = { status: "parsed", value: output };
  const { observation } = verify();
  assert.deepEqual(programReviewPreview(draft, [capture], proposed, authority), {
    status: "projected",
    preview: {
      bindingId: draft.binding.bindingId,
      bindingRevision: draft.binding.revision,
      recipeId: draft.recipe.recipeId,
      recipeRevision: draft.recipe.revision,
      editionYear,
      documents: [observation.evidence],
      observations: { lineup: observation },
      steps: [
        { stepId: "entry", required: true, outcome: "collected", evidence: observation.evidence },
      ],
      requiredCollectionComplete: true,
    },
  });
  assert.deepEqual(
    programReviewPreview(draft, [capture, capture], proposed, authority),
    blocked("programCaptureMismatch"),
  );
  assert.deepEqual(
    programReviewPreview(draft, [{ ...capture, url: sourceUrl + "?alias" }], proposed, authority),
    blocked("programCaptureMismatch"),
  );
  const otherFields = {
    status: "parsed",
    value: { ...output, candidate: { ...candidate, city: "North Park" } },
  };
  assert.deepEqual(
    programReviewPreview(draft, [capture], otherFields, authority),
    blocked("programCandidateOutOfScope"),
  );
  assert.deepEqual(
    programReviewPreview(
      draft,
      [capture],
      { status: "failed", reason: "resourceLimit" },
      authority,
    ),
    blocked("replayUnavailable"),
  );
});

test("a program cannot authorize publication fields or override the caller's authority", () => {
  for (const extra of [
    { ticketsUrl: sourceUrl },
    { ticketStatus: "available" },
    { headliners: ["Opening Act"] },
    { status: "cancelled" },
    { city: "North Park" },
    { organizer: {} },
    { lineupScope: "complete" },
    { warnings: ["Uncertain scope"] },
    { coverage: "complete" },
  ]) {
    assert.deepEqual(
      verify({ ...output, candidate: { ...candidate, ...extra } }),
      blocked("programCandidateOutOfScope"),
      JSON.stringify(extra),
    );
  }
  assert.deepEqual(
    verify(output, document, { ...authority, allowedFields: [] }),
    blocked("programCandidateOutOfScope"),
  );
  assert.deepEqual(
    verify({
      ...output,
      sourceProof: { ...proof, continuation: { ...proof.continuation, selector: "*" } },
    }),
    blocked("programCandidateOutOfScope"),
  );
});

test("an event cannot borrow another capture, source, edition or observation time", () => {
  for (const value of [
    { ...output, sourceProof: { ...proof, document: "foreign" } },
    { ...output, candidate: { ...candidate, festivalSlug: "another-festival" } },
    { ...output, candidate: { ...candidate, observedEditionYears: [2026] } },
    { ...output, candidate: { ...candidate, fetchedAt: "2026-12-09T14:00:01.000Z" } },
    {
      ...output,
      candidate: { ...candidate, evidence: candidate.evidence.map(() => candidate.evidence[0]) },
    },
  ]) {
    assert.deepEqual(verify(value), blocked("programCaptureMismatch"));
  }
  for (const capture of [
    { ...document, format: "json" },
    replace("<head>", '<head><base href="https://foreign.example.test/">'),
    replace(`href="${sourceUrl}"`, 'href="https://foreign.example.test/edition/"'),
  ]) {
    assert.deepEqual(verify(output, capture), blocked("programCaptureMismatch"));
  }
});

test("dates, the named edition and continuation each require their own visible witness", () => {
  for (const capture of [
    replace("07. &amp; 08.", "07. &amp; 09."),
    replace("2027 — North Park", "2027 — 08. &amp; 09. August 2027"),
    replace("Lineup 2027", "Lineup 2026"),
    replace('class="heading"', 'class="heading" style="opacity:.0 !important"'),
    replace('class="heading"', 'class="heading" aria-label="Archive 2026"'),
    replace('class="continuation"', 'class="continuation" aria-hidden="true"'),
    replace(note, "The lineup is final."),
  ]) {
    assert.deepEqual(verify(output, capture), blocked("programLineupUnproven"));
  }
  assert.deepEqual(
    verify(output, document, { ...authority, continuationText: "The lineup is final." }),
    blocked("programLineupUnproven"),
  );
  const nested = "07. &amp; 08. August 2027";
  const overlap = {
    ...document,
    body: document.body
      .replace('<p class="dates">07. &amp; 08. August 2027 — North Park</p>', "")
      .replace("Lineup 2027", `Lineup <span class="dates">${nested}</span>`),
  };
  assert.deepEqual(
    verify(
      {
        ...output,
        sourceProof: { ...proof, heading: { ...proof.heading, text: `Lineup ${rangeText}` } },
      },
      overlap,
    ),
    blocked("programLineupUnproven"),
  );
});

test("many deeply nested dates and a large hidden block in an act link do not repeat work", () => {
  const dates = "<b>".repeat(1000) + "<p class=dates>".repeat(1200);
  const ambiguous = replace("</body>", dates + "</body>");
  assert.deepEqual(
    withinCpuBudget(() => verify(output, ambiguous)),
    blocked("programLineupUnproven"),
  );
  const padded = replace("Quiet <i>", `Quiet <b hidden>${"<br>".repeat(80_000)}</b><i>`);
  assert.equal(withinCpuBudget(() => verify(output, padded)).status, "verified");
});

test("every active artist-route witness in the scope must agree, even when the program omits it", () => {
  for (const capture of [
    replace(" hidden>Unpublished", ">Unpublished"),
    replace("/info", "https://foreign.example.test/artists/elsewhere"),
    replace("/info", "../artists/elsewhere"),
    replace("/info", "/ARTISTS/elsewhere"),
    replace("/info", "/artists/opening-act/"),
    replace(
      '/artists/opening-act"><span>',
      '/artists/opening-act" aria-label="Different Artist"><span>',
    ),
    replace('/artists/opening-act"><span>', '/artists/opening-act" aria-disabled="true"><span>'),
    replace("OPENING</span><br>ACT", "OPEN</span><br>ING ACT"),
  ]) {
    assert.deepEqual(verify(output, capture), blocked("programLineupUnproven"));
  }
  const oneItem = {
    ...proof,
    items: proof.items.slice(0, 1),
    interval: { ...proof.interval, cardCount: 1 },
  };
  assert.deepEqual(
    verify({
      candidate: { ...candidate, lineup: candidate.lineup.slice(0, 1) },
      sourceProof: oneItem,
    }),
    blocked("programLineupUnproven"),
  );
  assert.deepEqual(
    verify({ ...output, sourceProof: { ...proof, items: proof.items.toReversed() } }),
    blocked("programLineupUnproven"),
  );
});

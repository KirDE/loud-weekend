import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { verifyProgramDateEvidence } from "../lib/ingestion/recipe-program/date-evidence.ts";
import { RECIPE_PROGRAM_ENGINE } from "../lib/ingestion/recipe-program/protocol.ts";
import {
  prepareProgramCaptureSet,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const sourceUrl = "https://festival.example.test/edition/";
const observedAt = "2026-12-09T14:00:00.000Z";
const editionYear = 2027;
const startDate = "2027-07-07";
const endDate = "2027-07-10";
const primaryStatement = "7TH - 10TH JULY 2027";
const allowedFields = ["startDate", "endDate"];
const authority = { sourceUrl, editionYear, festivalSlug: "forest-festival", allowedFields };

function documentAt(primary = primaryStatement, secondary = primaryStatement) {
  return {
    stepId: "entry",
    url: sourceUrl,
    format: "html",
    observedAt,
    body: [
      "<html><head><title>Forest Festival</title></head><body>",
      '<header><p class="dates">' + primary + "</p></header>",
      '<nav><p class="dates">' + secondary + "</p></nav>",
      "</body></html>",
    ].join(""),
  };
}

function proposal() {
  return {
    candidate: {
      schemaVersion: 1,
      festivalSlug: authority.festivalSlug,
      sourceUrl,
      fetchedAt: observedAt,
      startDate,
      endDate,
      evidence: allowedFields.map((field) => ({
        field,
        sourceUrl,
        observedAt,
        excerpt: primaryStatement,
      })),
      warnings: [],
      observedEditionYears: [editionYear],
      fieldEditionYears: { startDate: [editionYear], endDate: [editionYear] },
    },
    sourceProof: {
      document: "entry",
      interval: {
        startDate,
        endDate,
        witnesses: ["header", "nav"].map((selector) => ({
          kind: "visible",
          scope: { selector },
          selector: ".dates",
          format: "englishOrdinalRange",
          template: "{range} {year}",
          statement: primaryStatement,
        })),
      },
    },
  };
}

const verify = (claim = proposal(), document = documentAt(), scope = authority) =>
  verifyProgramDateEvidence(claim, document, scope);
const blocked = (reason) => ({ status: "blocked", reason });
const outOfScope = blocked("programCandidateOutOfScope");
const mismatch = blocked("programCaptureMismatch");
const unproven = blocked("programDateIntervalUnproven");

test("a verified date observation uses the sealed document's identity and original witness", () => {
  const document = documentAt();
  const claim = proposal();
  claim.candidate.evidence[0].excerpt = "Caller-provided prose is not part of the proof";
  assert.deepEqual(verify(claim, document), {
    status: "verified",
    witnesses: ["header", "nav"].map((selector) => ({
      kind: "visible",
      scope: { selector },
      selector: ".dates",
      statement: primaryStatement,
    })),
    observation: {
      stepId: document.stepId,
      documentSha256: createHash("sha256").update(document.body).digest("hex"),
      url: sourceUrl,
      observedAt,
      startDate,
      endDate,
      primaryStatement,
    },
  });
});

test("the sealed executable date summary matches the retained result and capture", () => {
  const { stepId: _stepId, ...capture } = documentAt();
  const binding = {
    version: 1,
    bindingId: "dates",
    revision: 1,
    editionYear,
    origin: new URL(sourceUrl).origin,
    entryPath: new URL(sourceUrl).pathname,
    documentPaths: [new URL(sourceUrl).pathname],
  };
  const recipe = {
    version: 2,
    recipeId: "dates",
    revision: 1,
    engine: RECIPE_PROGRAM_ENGINE,
    source: "function parse(input) { return input; }",
  };
  const expiry = "2026-12-10T14:00:00.000Z";
  const now = "2026-12-09T14:01:00.000Z";
  const acquisition = [
    {
      requestedUrl: sourceUrl,
      finalUrl: sourceUrl,
      status: 200,
      redirects: [],
      contentType: "text/html",
    },
  ];
  const payload = JSON.stringify({ status: "parsed", value: proposal() });
  const outcome = { status: "dates", startDate, endDate, primaryStatement };
  const seal = (summary) =>
    prepareProgramCaptureSet(binding, recipe, [capture], expiry, acquisition, {
      payload,
      outcome: summary,
    });
  const sealed = seal(outcome);
  const replay = (programPayload) =>
    verifySealedProgramCaptures(
      binding,
      recipe,
      sealed.sha256,
      sealed.manifest,
      [capture],
      now,
      programPayload,
    );
  assert.deepEqual(replay(payload).programOutcome, outcome);
  assert.deepEqual(replay(undefined), { status: "unavailable", reason: "missingDocument" });
  assert.deepEqual(replay(payload + " "), { status: "invalid" });
  assert.throws(
    () => seal({ ...outcome, endDate: "2027-07-11" }),
    /Invalid executable recipe result/,
  );
});

test("corroborating title and visible text can prove a closed consecutive interval", () => {
  const claim = proposal();
  const document = documentAt("Edition 2027: 7, 8, 9 and 10 July");
  document.body = document.body.replace(
    "<title>Forest Festival</title>",
    "<title>Forest 2027 – July 7-8-9-10</title>" +
      '<link rel="canonical" href="' +
      sourceUrl +
      '">',
  );
  const [main] = claim.sourceProof.interval.witnesses;
  claim.sourceProof.interval.witnesses = [
    {
      ...main,
      format: "englishDayList",
      template: "Edition {year}: {range}",
      statement: "Edition 2027: 7, 8, 9 and 10 July",
    },
    {
      kind: "title",
      format: "englishMonthDayChain",
      template: "Forest {year} – {range}",
      statement: "Forest 2027 – July 7-8-9-10",
    },
  ];
  assert.equal(
    verify(claim, document, { ...authority, requireCanonical: true }).status,
    "verified",
  );
  const gapped = { ...document, body: document.body.replace("7-8-9-10", "7-9-10") };
  claim.sourceProof.interval.witnesses[1].statement = "Forest 2027 – July 7-9-10";
  assert.deepEqual(verify(claim, gapped), unproven);
});

test("corroboration rejects changed, archived, malformed, hidden and overlapping witnesses", () => {
  assert.deepEqual(
    verify(proposal(), documentAt(primaryStatement, "8TH - 11TH JULY 2027")),
    unproven,
  );
  const negatives = [
    ["7TH - 10TH JULY 2026", "2026-07-07", "2026-07-10"],
    ["7RD - 10TH JULY 2027", startDate, endDate],
    ["32ND - 33RD JULY 2027", "2027-07-32", "2027-07-33"],
    ["10TH - 7TH JULY 2027", endDate, startDate],
  ];
  for (const [statement, startDate, endDate] of negatives) {
    const claim = proposal();
    Object.assign(claim.candidate, { startDate, endDate });
    Object.assign(claim.sourceProof.interval, { startDate, endDate });
    for (const witness of claim.sourceProof.interval.witnesses) witness.statement = statement;
    assert.deepEqual(verify(claim, documentAt(statement, statement)), unproven, statement);
  }
  const hidden = documentAt();
  hidden.body = hidden.body.replace("<nav>", '<nav style="opacity:+.0e+0%">');
  assert.deepEqual(verify(proposal(), hidden), unproven);
  const overlap = proposal();
  overlap.sourceProof.interval.witnesses[1] = {
    ...overlap.sourceProof.interval.witnesses[0],
    scope: undefined,
    selector: "header",
  };
  assert.deepEqual(verify(overlap), unproven);
  const falseStatement = proposal();
  falseStatement.sourceProof.interval.witnesses[1].statement = "7th - 10th July 2027";
  assert.deepEqual(verify(falseStatement), unproven);
});

test("an alternative source, capture time, document kind or canonical reference blocks the proof", () => {
  assert.deepEqual(
    verify(proposal(), { ...documentAt(), url: "https://foreign.example.test/" }),
    mismatch,
  );
  assert.deepEqual(verify(proposal(), { ...documentAt(), stepId: "document-1" }), mismatch);
  assert.deepEqual(verify(proposal(), { ...documentAt(), format: "json" }), mismatch);
  assert.deepEqual(
    verify(proposal(), { ...documentAt(), observedAt: "2026-12-10T14:00:00.000Z" }),
    mismatch,
  );
  assert.deepEqual(
    verify(proposal(), documentAt(), { ...authority, requireCanonical: true }),
    mismatch,
  );
  for (const marker of [
    '<link rel="canonical" href="https://foreign.example.test/">',
    '<base href="' + sourceUrl + '">',
    '<link rel="canonical" href="' +
      sourceUrl +
      '"><link rel="canonical" href="' +
      sourceUrl +
      '">',
  ]) {
    const document = documentAt();
    document.body = document.body.replace("</head>", marker + "</head>");
    assert.deepEqual(verify(proposal(), document), mismatch);
  }
});

test("the program cannot widen the authorized fields or supply a different proof grammar", () => {
  const ticket = proposal();
  ticket.candidate.ticketStatus = "available";
  assert.deepEqual(verify(ticket), outOfScope);
  assert.deepEqual(
    verify(proposal(), documentAt(), { ...authority, allowedFields: [...allowedFields, "lineup"] }),
    outOfScope,
  );
  const duplicates = proposal();
  duplicates.candidate.evidence[1].field = "startDate";
  assert.deepEqual(verify(duplicates), mismatch);
  const wrongFieldYear = proposal();
  wrongFieldYear.candidate.fieldEditionYears.endDate = [2026];
  assert.deepEqual(verify(wrongFieldYear), mismatch);
  const pseudo = proposal();
  pseudo.sourceProof.interval.witnesses[0].selector = ".dates:first-child";
  assert.deepEqual(verify(pseudo), outOfScope);
  const unframed = proposal();
  unframed.sourceProof.interval.witnesses[0].template = "{range}{year}";
  assert.deepEqual(verify(unframed), outOfScope);
});

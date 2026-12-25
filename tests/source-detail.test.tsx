import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../components/LanguageProvider";
import { SourceDetail } from "../components/SourceDetail";
import type { SourceDetail as Detail } from "../lib/ingestion/source-detail";
import { nextSourceAction, sourceState } from "../lib/ingestion/source-state";

const at = new Date("2026-12-01T10:00:00Z");
const healthy = {
  enabled: true,
  claimable: true,
  deprecatedAt: null,
  consecutiveFailures: 0,
  lastAttemptAt: at,
};

test("each state and cause of a source has one next action", () => {
  const http = (status: number) => ({ reason: "http", status });
  const cause = (reason: string) => ({ reason, status: null });
  const failing = { ...healthy, consecutiveFailures: 1 };
  for (const [source, failure, state, action] of [
    [healthy, null, "working", "none"],
    [{ ...healthy, lastAttemptAt: null }, null, "waiting", "wait"],
    [{ ...healthy, paused: true }, cause("originPaused"), "paused", "wait"],
    [{ ...failing, enabled: false }, http(404), "retired", "none"],
    [{ ...failing, claimable: false }, http(404), "notChecked", "noRecipe"],
    [{ ...failing, deprecatedAt: at }, http(410), "deprecated", "replaceSource"],
    [{ ...failing, deprecatedAt: at }, null, "deprecated", "wait"],
    [failing, null, "failing", "wait"],
    [failing, http(503), "failing", "wait"],
    [failing, http(301), "failing", "pageMoved"],
    [failing, http(403), "failing", "accessRefused"],
    [failing, cause("destinationChanged"), "failing", "pageMoved"],
    [failing, cause("deadline"), "failing", "wait"],
    [failing, cause("unexpectedError"), "failing", "wait"],
    [failing, cause("executionFailed"), "failing", "repairProgram"],
    [failing, cause("linkEvidence"), "failing", "compareRecipe"],
    [failing, cause("selectionNotApplicable"), "failing", "compareRecipe"],
    [failing, cause("codeOfALaterRelease"), "failing", "wait"],
  ] as const) {
    assert.equal(sourceState(source), state);
    const movable = !source.deprecatedAt;
    const found = nextSourceAction(state, failure, movable);
    assert.equal(found, action, `${state} ${failure?.reason}`);
  }
  // moveSource also refuses a source with a fetch override.
  assert.equal(nextSourceAction("failing", http(404), false), "replaceSource");
  assert.equal(nextSourceAction("failing", http(403), false), "accessRefused");
});

const step = { role: "tickets", status: null, error: null };
const check = { id: "check", at, revision: 1, outcome: "failed", capture: null, candidateId: null };
const source: Detail = {
  id: "source",
  festival: "Fixture Festival",
  festivalSlug: "fixture",
  editionYear: 2027,
  editionState: "CURRENT",
  url: "https://festival.example.test/",
  state: "failing",
  action: "pageMoved",
  consecutiveFailures: 1,
  failureStartedAt: at,
  lastSuccessAt: null,
  nextRunAt: at,
  recipe: { revision: 1, generation: 1, stored: null },
  selections: [],
  rollbackRevision: null,
  checks: [
    {
      ...check,
      steps: [
        { ...step, reason: "http", status: 404 },
        { ...step, reason: "codeOfALaterRelease" },
        { ...step, role: null, reason: "http" },
      ],
    },
  ],
};

for (const [language, sentence, otherStatus] of [
  [
    "en",
    "The page had to answer 200, but answered 404.",
    "The page had to answer 200, but answered with another code.",
  ],
  [
    "de",
    "Die Seite musste mit 200 antworten, hat aber mit 404 geantwortet.",
    "Die Seite musste mit 200 antworten, hat aber mit einem anderen Code geantwortet.",
  ],
  [
    "ru",
    "Страница должна была ответить кодом 200, но ответила кодом 404.",
    "Страница должна была ответить кодом 200, но ответила другим кодом.",
  ],
] as const)
  test(`the ${language} page explains a known reason and shows an unknown code`, () => {
    const page = renderToStaticMarkup(
      <LanguageProvider initialLanguage={language}>
        <SourceDetail source={source} />
      </LanguageProvider>,
    );
    assert(page.includes(`<strong>tickets: </strong>${sentence}</p>`));
    assert(page.includes(`<strong>tickets: </strong>codeOfALaterRelease</p>`));
    assert(page.includes(`<p>${otherStatus}</p>`));
    assert.match(page, /section=diagnostics#source-source"/);
  });

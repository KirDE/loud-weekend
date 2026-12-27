import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eventPrompt } from "../lib/ingestion/import-event-instructions.ts";
import { runProgramRevisionClient } from "../scripts/lineup-review-client.mjs";
import { relayLineupRequest } from "../scripts/lineup-review-relay.mjs";
import { textSha256 } from "../scripts/program-repair-command.mjs";
import {
  applyProgramRevision,
  executeProgramRevision,
  inspectProgramRevision,
  validProgramRevisionRequest,
} from "../scripts/program-revision-command.mjs";

const uuid = "8425af65-1931-4218-8518-1e906548f177";
const event = {
  kind: "recipe",
  profile: "candidate",
  decision: "completeCandidateHold",
  notice: "review",
  eventId: "a".repeat(64),
  sourceId: "source-id",
  attemptId: uuid,
  candidateId: "candidate-id",
  editionId: "edition-id",
  captureId: uuid,
  generation: 2,
  manifestSha256: "b".repeat(64),
};
const ids = [
  event.eventId,
  event.sourceId,
  uuid,
  event.candidateId,
  event.editionId,
  uuid,
  "2",
  event.manifestSha256,
];
const repairEvent = {
  kind: "recipe",
  profile: "program-repair",
  notice: "parser_error",
  eventId: event.eventId,
  sourceId: event.sourceId,
  attemptId: uuid,
  failureAuditId: "failure-audit",
};
const config = {
  target: "festival-radar-lineup@review.example.test",
  identityFile: "/private/lineup-key",
  knownHostsFile: "/private/known-hosts",
};
const source = "function parse(input) { return input.editionYear; }";
const caseSha256 = "c".repeat(64);
const artifact = (text) => ({ sha256: textSha256(text), text });
const page = (role, format, text) => ({
  role,
  format,
  url: "https://official.example.test/" + role,
  observedAt: "2027-01-02T03:04:05.000Z",
  ...artifact(text),
});
const ready = {
  status: "readyRevision",
  eventId: event.eventId,
  caseSha256,
  reason: event.decision,
  sourceUrl: "https://official.example.test/",
  festivalSlug: "test-festival",
  editionYear: 2027,
  revision: 3,
  generation: 2,
  program: artifact(source),
  verification: artifact(source + "\n"),
  observation: artifact("{}"),
  documents: [page("entry", "html", "<h1>Page</h1>"), page("page-1", "json", "[]")],
};
const applied = {
  status: "applied",
  eventId: event.eventId,
  auditId: "apply-audit",
  revision: 4,
  generation: 3,
  terminalMessage: "Парсер в БД исправлен, версия 4.",
};
const inspect = { operation: inspectProgramRevision, event };
const apply = { operation: applyProgramRevision, event, caseSha256, source };
const answer =
  (body, status = 0) =>
  () => ({ status, stdout: JSON.stringify(body) });

test("a revision request names one exact event and carries only replacement programs", () => {
  for (const request of [
    inspect,
    apply,
    { ...apply, verification: source },
    { ...inspect, event: repairEvent },
  ])
    assert(validProgramRevisionRequest(request));
  for (const request of [
    { ...inspect, source },
    { ...apply, caseSha256: "short" },
    { ...apply, source: "" },
    { ...apply, sourceId: "other" },
    { ...apply, event: { ...event, decision: "publish" } },
    { ...apply, event: { ...event, profile: "dates", decision: undefined } },
  ])
    assert(!validProgramRevisionRequest(request));
});

test("the relay sends a revision to the operator API and checks every returned document", () => {
  const calls = [];
  const launch = (command, args, options) => {
    calls.push([args.slice(1), JSON.parse(options.input)]);
    return { status: 0, stdout: JSON.stringify(ready) };
  };
  assert.deepEqual(relayLineupRequest(inspect, launch), ready);
  assert.deepEqual(calls, [[["POST", "/api/admin/importer-recipes/"], inspect]]);
  const run = (request, body, status) =>
    executeProgramRevision("node", [], request, answer(body, status), 3);
  for (const change of [
    { eventId: "d".repeat(64) },
    { documents: [] },
    { documents: [{ ...ready.documents[0], text: "changed" }] },
    { documents: [{ ...ready.documents[0], url: "file:///etc/passwd" }] },
    { program: { ...ready.program, text: "changed" } },
  ])
    assert.throws(() => run(inspect, { ...ready, ...change }));
  assert.deepEqual(run(apply, applied), applied);
  assert.deepEqual(run(inspect, applied), { ...applied, noReply: true });
  assert.throws(() => run(apply, { ...applied, eventId: "d".repeat(64) }));
  assert.throws(() => run(apply, ready));
  assert.deepEqual(
    run(apply, { status: "blocked", reason: "replacementUnproven", failure: "timeout", x: 1 }, 3),
    { status: "blocked", reason: "replacementUnproven", failure: "timeout" },
  );
});

test("the receiver lets the reviewer check the official site and correct the parser", () => {
  const { decision: _decision, ...plain } = event;
  for (const [review, kind] of [
    [event, "completeCandidateHold"],
    [{ ...event, decision: "warningHold" }, "warningHold"],
    [{ ...event, decision: "pageRosterAdditions" }, "pageRosterAdditions"],
    [plain, "candidate"],
  ]) {
    const prompt = eventPrompt(review, "/runbook.md");
    assert(prompt.includes(`revise-inspect ${kind} ${ids.join(" ")}.`));
    assert(prompt.includes(`revise-apply ${kind} ${ids.join(" ")} followed`));
    assert.match(prompt, /official website/);
    assert.match(prompt, /only the sealed evidence supports an approval/);
  }
  const repair = eventPrompt(repairEvent, "/runbook.md");
  assert(repair.includes(`revise-inspect repair ${ids.slice(0, 3).join(" ")} failure-audit.`));
  assert.doesNotMatch(repair, /Do not fetch/);
});

test(
  "the client saves the case privately and submits the replacement files",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "program-revision-"));
    try {
      const requests = [];
      const launch = (_command, ssh, { input }) => {
        assert.equal(ssh.at(-1), "festival-lineup-review");
        const request = JSON.parse(input);
        requests.push(request);
        const inspection = request.operation === inspectProgramRevision;
        return { status: 0, stdout: JSON.stringify(inspection ? ready : applied) };
      };
      const run = (...args) => runProgramRevisionClient(args, config, launch, root);
      const opened = await run("revise-inspect", "completeCandidateHold", ...ids);
      assert.deepEqual(opened.files, ["program.js", "verification.js", "observation.json"]);
      assert(!JSON.stringify(opened).includes(source));
      for (const [index, { file, sha256 }] of opened.documents.entries()) {
        const text = await readFile(join(opened.directory, file), "utf8");
        assert.equal(text, ready.documents[index].text);
        assert.equal(textSha256(text), sha256);
      }
      const write = (name) => writeFile(join(opened.directory, name), source, { mode: 0o600 });
      await write("replacement.js");
      const submit = ["revise-apply", "completeCandidateHold", ...ids, caseSha256];
      assert.deepEqual(await run(...submit), applied);
      await assert.rejects(run(...submit, "--pair"));
      await write("replacement-verification.js");
      assert.deepEqual(await run(...submit, "--pair"), applied);
      assert.deepEqual(requests, [inspect, apply, { ...apply, verification: source }]);
      await assert.rejects(run(...submit, "--force"));
      await assert.rejects(run("revise-apply", "completeCandidateHold", ...ids));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

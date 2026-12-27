import { repairResponseJson, repairArtifactText } from "../lib/ingestion/program-repair-wire.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  PROGRAM_WALL_MS,
  PROGRAM_TRANSACTION_MS,
  PROGRAM_INPUT_BYTES,
  REPAIR_HTTP_MS,
  REPAIR_REQUEST_BYTES,
  RECIPE_REQUEST_BYTES,
} from "../lib/ingestion/program-budgets.ts";
import { eventPrompt } from "../lib/ingestion/import-event-instructions.ts";
import { agentReply } from "./support/import-agent.mjs";
import { receiveEvent } from "../scripts/import-event-receiver.mjs";
import { runProgramRepairClient } from "../scripts/lineup-review-client.mjs";
import { relayLineupRequest } from "../scripts/lineup-review-relay.mjs";
import {
  applyProgramRepair,
  executeProgramRepair,
  inspectProgramRepair,
  textSha256,
  validProgramRepairRequest,
} from "../scripts/program-repair-command.mjs";

const event = {
  kind: "recipe",
  profile: "program-repair",
  notice: "parser_error",
  eventId: "a".repeat(64),
  sourceId: "source-id",
  attemptId: "8425af65-1931-4218-8518-1e906548f177",
  failureAuditId: "failure-audit",
};
const config = {
  target: "festival-radar-lineup@review.example.test",
  identityFile: "/private/lineup-key",
  knownHostsFile: "/private/known-hosts",
};
const args = [event.eventId, event.sourceId, event.attemptId, event.failureAuditId];
const source = "function parse(input) { return input.editionYear; }";
const artifact = (text) => ({ sha256: textSha256(text), text });
const ready = {
  status: "ready",
  caseId: "program-case",
  eventId: event.eventId,
  sourceUrl: "https://official.example.test/",
  editionYear: 2027,
  generation: 2,
  revision: 2,
  program: artifact(source),
  healthy: artifact("<h1>Healthy original</h1>"),
  failed: artifact("<h1>Changed original</h1>"),
};
const applied = {
  status: "applied",
  caseId: ready.caseId,
  eventId: event.eventId,
  auditId: "apply-audit",
  generation: 3,
  revision: 3,
  programSha256: textSha256(source),
  terminalMessage: "Парсер обновлён в БД до версии 3.",
};
const inspect = { operation: inspectProgramRepair, event };
const apply = { operation: applyProgramRepair, event, caseId: ready.caseId, source };

test("the relay and client explain blocked repairs using only the bound submission", () => {
  const replay = {
    caseId: ready.caseId,
    eventId: event.eventId,
    festivalSlug: "test-festival",
    editionYear: 2027,
    previousRevision: 2,
    revision: 5,
    originalFailure: "resourceLimit",
    programSha256: textSha256(source),
  };
  const response = {
    status: "blocked",
    reason: "healthyReplayFailed",
    failure: "resourceLimit",
    replay,
    terminalMessage: "untrusted text from response",
  };
  const receive = (body, request = apply) =>
    executeProgramRepair("/usr/bin/ssh", [], request, () => ({
      status: 0,
      stdout: JSON.stringify(
        relayLineupRequest(request, () => ({ status: 3, stdout: JSON.stringify(body) })),
      ),
    }));
  const result = receive(response);
  assert.equal(result.reason, response.reason);
  for (const part of [
    "test-festival 2027",
    "парсер",
    "2 → 5",
    "resourceLimit",
    "контрольном снимке",
    "Замену не проверяли",
    "не применена",
    ready.caseId,
  ])
    assert.ok(result.terminalMessage.includes(part), part);
  assert.doesNotMatch(result.terminalMessage, /untrusted|function parse|https:/u);
  const rejected = receive({ status: "blocked", reason: "replacementUnproven", replay });
  assert.match(rejected.terminalMessage, /подтвердить данные замены/u);
  assert.doesNotMatch(rejected.terminalMessage, /не проверяли/u);
  const refusal = { status: "blocked", reason: "selectionRefused" };
  const detail = "Executable recipe selection requires verified ordinary admission";
  const refused = receive({ ...refusal, detail, replay });
  assert.equal(refused.detail, detail);
  assert.ok(
    refused.terminalMessage.includes(`Правила выбора версии не допускают эту замену (${detail}).`),
  );
  assert.deepEqual(receive({ ...refusal, detail: "x".repeat(500) }).detail, "x".repeat(500));
  for (const unsafe of ["x".repeat(501), "two\nlines", { nested: detail }])
    assert.deepEqual(receive({ ...refusal, detail: unsafe }), refusal);
  const verification = "function parse() { return {}; }";
  const pair = { ...apply, verification };
  const paired = receive(
    {
      status: "blocked",
      reason: "healthyVerificationChanged",
      replay: { ...replay, verificationSha256: textSha256(verification) },
    },
    pair,
  );
  assert.match(paired.terminalMessage, /парсер и верификатор/u);
  assert.match(paired.terminalMessage, /Изменил.*доказательств/iu);
  assert.doesNotMatch(paired.terminalMessage, /не проверяли/u);
  assert.deepEqual(receive({ ...response, noReply: true }), {
    status: "blocked",
    reason: response.reason,
    noReply: true,
  });
  assert.throws(() => receive(response, pair));
  assert.throws(() => receive(response, inspect));
  for (const changes of [
    { eventId: "b".repeat(64) },
    { caseId: "other" },
    { programSha256: "b".repeat(64) },
    { revision: 2 },
    { originalFailure: "bad\nmessage" },
    { festivalSlug: "untrusted text" },
  ])
    assert.throws(() => receive({ ...response, replay: { ...replay, ...changes } }));
});

test("the existing relay accepts only the exact restricted repair commands", () => {
  const launch = (command, args, { input }) => {
    assert.equal(command, process.execPath);
    assert.deepEqual(args.slice(-2), ["POST", "/api/admin/importer-recipes/"]);
    assert.deepEqual(JSON.parse(input), apply);
    return { status: 0, stdout: JSON.stringify(applied) };
  };
  assert.deepEqual(relayLineupRequest(apply, launch), applied);
  assert(!validProgramRepairRequest({ ...apply, targetRevision: 7 }));
  assert(!validProgramRepairRequest({ ...inspect, event: { ...event, profile: "lineup" } }));
  assert.throws(() => relayLineupRequest({ ...apply, source: "x".repeat(524_289) }, launch));
  assert.throws(
    () =>
      relayLineupRequest(inspect, () => ({
        status: 0,
        stdout: JSON.stringify({ ...ready, failed: { ...ready.failed, sha256: "b".repeat(64) } }),
      })),
    /Invalid program repair artifact/,
  );
  assert.equal(
    relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(applied) })).noReply,
    true,
  );
  const inspectAfterApply = () => ({ status: 0, stdout: JSON.stringify(applied) });
  const transportedInspection = () => ({
    status: 0,
    stdout: JSON.stringify(relayLineupRequest(inspect, inspectAfterApply)),
  });
  assert.deepEqual(executeProgramRepair("/usr/bin/ssh", [], inspect, transportedInspection), {
    ...applied,
    noReply: true,
  });
  const message = eventPrompt(event, "/runbooks/importer");
  assert(message.includes("repair-inspect " + args.join(" ")));
  assert(message.includes("repair-apply " + args.join(" ")));
  assert(!message.includes("healthy original"));
});

const fixtureLinked = (item, content) => ({
  ...item,
  linkedText: {
    url: ready.sourceUrl + "assets/module.js",
    observedAt: "2026-12-10T01:00:00.000Z",
    ...artifact(content),
  },
});
const linkedReady = {
  ...ready,
  healthy: fixtureLinked(ready.healthy, "healthy official text"),
  failed: fixtureLinked(ready.failed, "failed official text"),
};

test("the repair transport verifies both linked artifacts and matches their exact source route", () => {
  const receive = (response) =>
    executeProgramRepair("/usr/bin/ssh", [], inspect, () => ({
      status: 0,
      stdout: JSON.stringify(response),
    }));
  assert.deepEqual(receive(linkedReady), linkedReady);
  assert.throws(
    () => receive({ ...linkedReady, failed: ready.failed }),
    /Incomplete program repair pair/,
  );
  for (const tampered of [
    { ...linkedReady.failed.linkedText, url: "https://foreign.example.test/assets/module.js" },
    { ...linkedReady.failed.linkedText, url: ready.sourceUrl + "assets/different.js" },
    { ...linkedReady.failed.linkedText, text: "changed bytes" },
  ])
    assert.throws(() =>
      receive({ ...linkedReady, failed: { ...linkedReady.failed, linkedText: tampered } }),
    );

  const prompt = eventPrompt(event, "/runbooks/importer");
  assert(prompt.includes("failed-linked.txt") && prompt.includes("without executing"));
});

const followed = (item, number) => ({
  ...item,
  requiredHtml: {
    role: "article",
    url: ready.sourceUrl + "reports/2027-release" + number,
    observedAt: "2026-12-10T01:00:00.000Z",
    ...artifact("<main>Report " + number + "</main>"),
  },
});
const followReady = {
  ...ready,
  status: "readyFollow",
  followLinkPattern: "^/reports/2027-release\\d+/?$",
  healthy: followed(ready.healthy, 1),
  failed: followed(ready.failed, 2),
};

test("follow repair binds both changing articles to one exact role, edition and approved path rule", () => {
  const receive = (response) =>
    executeProgramRepair("/usr/bin/ssh", [], inspect, () => ({
      status: 0,
      stdout: JSON.stringify(
        relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(response) })),
      ),
    }));
  assert.deepEqual(receive(followReady), followReady);
  for (const changed of [
    { status: "ready" },
    { status: "ready", followLinkPattern: undefined },
    { editionYear: 2028 },
    { followLinkPattern: "^/reports/2027-release.*$" },
    { followLinkPattern: "^/reports/2027-release2/?$" },
    { failed: ready.failed },
  ])
    assert.throws(() => receive({ ...followReady, ...changed }));
  const child = followReady.failed.requiredHtml;
  for (const changed of [
    { role: "other" },
    { url: child.url + "?" },
    { url: child.url.replace("2027", "2026") },
    { url: child.url.replace("official", "other") },
    { text: "wrong" },
    artifact("x".repeat(10_485_761)),
  ])
    assert.throws(() =>
      receive({
        ...followReady,
        failed: { ...followReady.failed, requiredHtml: { ...child, ...changed } },
      }),
    );
  assert(eventPrompt(event, "/runbooks/importer").includes("childDocuments"));
});

const chainCapture = (item, path) => ({
  ...item,
  chainedHtml: [
    {
      role: "updates",
      url: ready.sourceUrl + "updates/",
      observedAt: "2026-12-10T01:00:00.000Z",
      ...artifact('<a href="' + path + '">Announcement</a>'),
    },
    {
      role: "announcement",
      url: ready.sourceUrl + path,
      observedAt: "2026-12-10T01:00:01.000Z",
      ...artifact("<h1>" + path + "</h1>"),
    },
  ],
});

const chainReady = {
  ...ready,
  status: "readyChain",
  healthy: chainCapture(ready.healthy, "updates/first/"),
  failed: chainCapture(ready.failed, "updates/second/"),
};

test("chained repair requires a versioned pair with ordered, untampered role evidence", () => {
  const receive = (response) =>
    executeProgramRepair("/usr/bin/ssh", [], inspect, () => ({
      status: 0,
      stdout: JSON.stringify(response),
    }));
  assert.deepEqual(receive(chainReady), chainReady);
  assert.throws(() => receive({ ...chainReady, status: "ready" }), /Invalid chained/);
  assert.throws(() => receive({ ...chainReady, failed: linkedReady.failed }), /Incomplete/);
  const [updates, article] = chainReady.failed.chainedHtml;
  for (const chainedHtml of [
    [updates],
    [article, updates],
    [{ ...updates, url: ready.sourceUrl + "other/" }, article],
    [updates, { ...article, url: "https://foreign.example.test/updates/" }],
    [updates, { ...article, text: "tampered" }],
  ])
    assert.throws(() => receive({ ...chainReady, failed: { ...chainReady.failed, chainedHtml } }));
  assert(eventPrompt(event, "/runbooks/importer").includes("chainDocuments"));
});

test("additional repair evidence keeps optional HTML apart from approved ticket endpoints", () => {
  const inspectDocuments = (response) =>
    executeProgramRepair("/usr/bin/ssh", [], inspect, () => ({
      status: 0,
      stdout: JSON.stringify(
        relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(response) })),
      ),
    }));
  const ticketSupplement = {
    role: "stock",
    format: "json",
    url: "https://stock.example.test/stock?id=271",
    purchaseUrl: "https://checkout.example.test/buy",
    primary: { role: "artists", targetPath: "/artists" },
  };
  const artists = {
    role: "artists",
    format: "html",
    url: ready.sourceUrl + "artists",
    observedAt: "2026-12-10T00:00:00.000Z",
    ...artifact("<main>Artists</main>"),
  };
  const stock = {
    role: "stock",
    format: "json",
    url: ticketSupplement.url,
    observedAt: "2026-12-10T00:00:01.000Z",
    ...artifact('{"ordinary":"open"}'),
  };
  const response = {
    ...ready,
    status: "readyDocuments",
    ticketSupplement,
    healthy: { ...ready.healthy, extraDocuments: [artists, stock] },
    failed: { ...ready.failed, extraDocuments: [artists, stock] },
  };
  assert.deepEqual(inspectDocuments(response), response);
  for (const extraDocuments of [
    [artists],
    [stock, artists],
    [artists, { role: "stock", absent: true }],
    [artists, { ...stock, format: "html" }],
    [artists, { ...stock, url: stock.url + "1" }],
    [artists, { ...stock, text: "changed" }],
    [artists, { ...stock, observedAt: "2026-12-09T01:00:00.000Z" }],
    [{ ...artists, url: "https://other.example.test/artists" }, stock],
  ])
    assert.throws(() =>
      inspectDocuments({ ...response, failed: { ...ready.failed, extraDocuments } }),
    );
  const optional = {
    ...ready,
    status: "readyDocuments",
    optionalHtml: true,
    healthy: { ...ready.healthy, extraDocuments: [artists] },
    failed: { ...ready.failed, extraDocuments: [{ role: "artists", absent: true }] },
  };
  assert.deepEqual(inspectDocuments(optional), optional);
  assert.throws(() => inspectDocuments({ ...optional, ticketSupplement }));
  assert.throws(() => inspectDocuments({ ...optional, status: "ready" }));
  for (const changed of [
    { role: "stock" },
    { format: "json" },
    { url: "https://other.example.test/artists" },
  ])
    assert.throws(() =>
      inspectDocuments({
        ...optional,
        failed: { ...ready.failed, extraDocuments: [{ ...artists, ...changed }] },
      }),
    );
  assert(eventPrompt(event, "/runbooks/importer").includes("extraDocuments"));
});

const observedAt = "2026-12-10T00:00:00.000Z";
const page = (index, route = "news/" + index, format = "html") => ({
  ...artifact(format === "html" ? "<p>Official " + index + "</p>" : '{"value":3}'),
  role: "page-" + index,
  url: ready.sourceUrl + route,
  format,
  observedAt,
});
const pages = (entry, extraDocuments) => ({
  ...entry,
  observedAt,
  extraDocuments,
  sequenceSha256: textSha256(
    JSON.stringify([
      ["entry", ready.sourceUrl, "html", observedAt, entry.sha256],
      ...extraDocuments.map((item) => [
        item.role,
        item.url,
        item.format,
        item.observedAt,
        item.sha256,
      ]),
    ]),
  ),
});
const sequence = {
  ...ready,
  status: "readyDocuments",
  pageSequence: {
    maxPages: 96,
    routes: [
      { path: "/stock", format: "json" },
      { prefix: "/news/", selector: "a" },
    ],
  },
  healthy: pages(ready.healthy, []),
  failed: pages(ready.failed, [page(1), page(2), page(3), page(4, "stock", "json")]),
};

test("repair-inspect carries the declared direct entry limit through both checks and saves exact bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "archive-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const response = {
    ...ready,
    entryMaxBytes: 1_048_576,
    healthy: artifact(ready.healthy.text.padEnd(628_131)),
    failed: artifact(ready.failed.text.padEnd(1_048_577)),
  };
  const launch = (_, __, { input }) => {
    const request = JSON.parse(input);
    assert.deepEqual(request, inspect);
    const result = relayLineupRequest(request, () => ({
      status: 0,
      stdout: JSON.stringify(response),
    }));
    return { status: 0, stdout: JSON.stringify(result) };
  };
  const opened = await runProgramRepairClient(["repair-inspect", ...args], config, launch, root);
  assert.equal(opened.status, "ready");
  assert.equal(opened.entryMaxBytes, response.entryMaxBytes);
  for (const sample of ["healthy", "failed"]) {
    const bytes = await readFile(join(opened.directory, sample + ".html"));
    assert.equal(bytes.length, sample === "healthy" ? 628_131 : 1_048_577);
    assert.equal(textSha256(bytes), response[sample].sha256);
    assert.equal(opened[sample + "DocumentSha256"], response[sample].sha256);
    assert(!JSON.stringify(opened).includes(response[sample].text.trim()));
  }
});

test("all repair samples share the page limit and preserve declared HTML roles", () => {
  const receive = (response) =>
    relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(response) }));
  const entryMaxBytes = 1_048_576;
  const full = artifact("é".repeat(524_288));
  const large = { ...ready, entryMaxBytes, healthy: full, failed: full };
  assert.deepEqual(receive(large), large);
  for (const key of ["healthy", "failed"]) {
    assert.throws(() => receive({ ...ready, [key]: artifact("x".repeat(10_485_761)) }));
    const grown = { ...large, [key]: artifact(full.text + "!") };
    assert.deepEqual(receive(grown), grown);
    assert.throws(() => receive({ ...large, [key]: artifact("é".repeat(5_242_880) + "!") }));
    assert.throws(() => receive({ ...large, [key]: { ...full, sha256: "b".repeat(64) } }));
  }
  for (const limit of [null, true, "1048576", 524_288, entryMaxBytes + 1])
    assert.throws(() => receive({ ...ready, entryMaxBytes: limit }));
  const required = { ...followReady, status: "ready" };
  delete required.followLinkPattern;
  required.failed = required.healthy;
  const bigger = artifact("é".repeat(1_048_576));
  const expanded = { ...ready, entryMaxBytes: 2_097_152, healthy: bigger, failed: bigger };
  assert.deepEqual(receive(expanded), expanded);
  const sample = {
    ...required.healthy,
    requiredHtml: { ...required.healthy.requiredHtml, ...bigger },
  };
  const pair = { ...required, requiredMaxBytes: 2_097_152, healthy: sample, failed: sample };
  assert.deepEqual(receive(pair), pair);
  const legacyEntry = { ...expanded, entryMaxBytes };
  const legacyPair = { ...pair, requiredMaxBytes: 1_048_576 };
  assert.deepEqual(receive(legacyEntry), legacyEntry);
  assert.deepEqual(receive(legacyPair), legacyPair);
  for (const change of [
    { role: "entry" },
    { url: ready.sourceUrl },
    artifact("x".repeat(10_485_761)),
  ]) {
    const changed = { ...sample, requiredHtml: { ...sample.requiredHtml, ...change } };
    assert.throws(() => receive({ ...legacyPair, healthy: changed, failed: changed }));
  }
  const both = { ...legacyPair, failed: { ...sample, ...bigger } };
  assert.deepEqual(receive(both), both);
  const undeclared = { ...pair };
  delete undeclared.requiredMaxBytes;
  assert.deepEqual(receive(undeclared), undeclared);
  for (const requiredMaxBytes of [1_048_577, 2_097_153, "2097152"])
    assert.throws(() => receive({ ...pair, requiredMaxBytes }));
  assert.throws(() => receive({ ...followReady, requiredMaxBytes: 2_097_152 }));
  assert.throws(() => receive({ ...expanded, failed: artifact("x".repeat(10_485_761)) }));
  for (const other of [
    linkedReady,
    required,
    followReady,
    chainReady,
    sequence,
    { ...ready, verification: ready.program },
  ])
    assert.throws(() => receive({ ...other, entryMaxBytes }));
  assert.throws(() => receive({ ...large, program: full }));
  assert(!validProgramRepairRequest({ ...inspect, entryMaxBytes }));
  assert(!validProgramRepairRequest({ ...apply, entryMaxBytes }));
});

test("repair relay binds entire same-origin page sequences independently, including entry alone", () => {
  const receive = (response) =>
    executeProgramRepair("/usr/bin/ssh", [], inspect, () => ({
      status: 0,
      stdout: JSON.stringify(
        relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(response) })),
      ),
    }));
  assert.deepEqual(receive(sequence), sequence);
  const url = "https://seller.example.test/events/2";
  const pin = {
    ...sequence,
    pageSequence: { maxPages: 3, routes: [{ url, format: "json" }] },
    failed: pages(ready.failed, [{ ...page(1, "stock", "json"), url }]),
  };
  assert.deepEqual(receive(pin), pin);
  for (const other of [url + "?id=1", url + "/", ready.sourceUrl + "events/2"]) {
    const failed = pages(ready.failed, [{ ...page(1, "stock", "json"), url: other }]);
    assert.throws(() => receive({ ...pin, failed }));
  }
  const max = pages(
    ready.healthy,
    Array.from({ length: 95 }, (_, i) => page(i + 1)),
  );
  assert.deepEqual(receive({ ...sequence, healthy: max }).healthy, max);
  const { pageSequence, failed } = sequence;
  for (const delta of [
    { status: "ready" },
    { optionalHtml: true },
    { ticketSupplement: {} },
    { pageSequence: { ...pageSequence, discovery: source } },
    { pageSequence: { ...pageSequence, maxPages: 4 } },
    { pageSequence: { ...pageSequence, maxPages: 97 } },
    { healthy: { ...sequence.healthy, sequenceSha256: failed.sequenceSha256 } },
    { failed: { ...failed, extraDocuments: failed.extraDocuments.slice(0, -1) } },
    { failed: { ...failed, extraDocuments: failed.extraDocuments.toReversed() } },
    { failed: { ...failed, observedAt: "2026-12-09T00:00:00.000Z" } },
  ])
    assert.throws(() => receive({ ...sequence, ...delta }));
  for (const children of [
    [page(2)],
    [page(1), page(2, "news/1")],
    [page(1, "other")],
    [page(1, "stock")],
    [page(1, "news/2/detail")],
    [page(1, "news/2?x")],
    [page(1, "news/2", "json")],
    [{ ...page(1), url: "https://other.example.test/news/2" }],
    [{ ...page(1), observedAt: "2026-12-09T23:59:59.999Z" }],
    [{ ...page(1), observedAt: "2026-12-35T00:00:00.000Z" }],
    [{ ...page(1), text: "changed" }],
    [{ ...page(1), absent: true }],
    [{ ...page(1), ...artifact("x".repeat(10_485_761)) }],
  ])
    assert.throws(() => receive({ ...sequence, failed: pages(ready.failed, children) }));
  assert(eventPrompt(event, "/runbooks/importer").includes("pageSequence"));
});

test("the receiver keeps the event retryable while its repair tool is unavailable", async () => {
  const root = await mkdtemp(join(tmpdir(), "program-receiver-"));
  try {
    const apiConfig = join(root, "fixture.json");
    await writeFile(
      apiConfig,
      JSON.stringify({ baseUrl: "https://example.test", token: "fixture" }),
    );
    const receiver = { apiConfig, stateDir: join(root, "state"), runbook: "/runbooks/importer" };
    const submitted = [];
    const deps = {
      fetch: async (url) => agentReply(url),
      lineupToolAvailable: async () => false,
      submit: async (job) => {
        submitted.push(job);
        return { status: "accepted", runId: "fixture-run" };
      },
    };
    const reject = { message: "Program repair client temporarily unavailable" };
    await assert.rejects(receiveEvent(event, receiver, deps), reject);
    await assert.rejects(
      receiveEvent(event, { ...receiver, programRepairTool: true }, deps),
      reject,
    );
    assert.deepEqual(submitted, []);
    const active = { ...receiver, programRepairTool: true };
    const installed = { ...deps, lineupToolAvailable: async () => true };
    assert.equal((await receiveEvent(event, active, installed)).status, "accepted");
    assert.equal((await receiveEvent(event, active, installed)).status, "accepted");
    assert.equal(submitted.length, 1);
    assert(submitted[0].message.includes("repair-inspect"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test(
  "the OpenClaw client keeps original bytes private and submits one replacement file",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "program-repair-"));
    try {
      let evidence = { ...linkedReady, originalFailure: "resourceLimit" };
      const launch = (command, ssh, { input }) => {
        assert.equal(command, "/usr/bin/ssh");
        assert.equal(ssh.at(-1), "festival-lineup-review");
        const request = JSON.parse(input);
        assert.deepEqual(request, request.operation === inspectProgramRepair ? inspect : apply);
        return {
          status: 0,
          stdout: JSON.stringify(request.operation === inspectProgramRepair ? evidence : applied),
        };
      };
      const opened = await runProgramRepairClient(
        ["repair-inspect", ...args],
        config,
        launch,
        root,
      );
      assert.equal(opened.programSha256, ready.program.sha256);
      assert.equal(opened.originalFailure, "resourceLimit");
      assert.equal(opened.failedDocumentSha256, ready.failed.sha256);
      assert.equal(await readFile(join(opened.directory, "program.js"), "utf8"), source);
      assert.equal(
        await readFile(join(opened.directory, "failed.html"), "utf8"),
        ready.failed.text,
      );
      assert(!JSON.stringify(opened).includes(ready.healthy.text));
      assert.equal(opened.failedLinkedTextSha256, linkedReady.failed.linkedText.sha256);
      assert.equal(
        await readFile(join(opened.directory, "failed-linked.txt"), "utf8"),
        linkedReady.failed.linkedText.text,
      );
      assert(!JSON.stringify(opened).includes(linkedReady.failed.linkedText.text));
      evidence = followReady;
      const current = await runProgramRepairClient(
        ["repair-inspect", ...args],
        config,
        launch,
        root,
      );
      for (const [index, item] of [followReady.healthy, followReady.failed].entries()) {
        const { text, ...metadata } = item.requiredHtml;
        const { file, ...reported } = current.childDocuments[index];
        assert.deepEqual(reported, metadata);
        assert.equal(await readFile(join(current.directory, file), "utf8"), text);
        assert(!JSON.stringify(current).includes(text));
      }
      evidence = chainReady;
      const chained = await runProgramRepairClient(
        ["repair-inspect", ...args],
        config,
        launch,
        root,
      );
      const chainDocuments = [...chainReady.healthy.chainedHtml, ...chainReady.failed.chainedHtml];
      for (const [{ text, ...metadata }, { file, ...reported }] of chainDocuments.map(
        (document, index) => [document, chained.chainDocuments[index]],
      )) {
        assert.deepEqual(reported, metadata);
        assert.equal(await readFile(join(chained.directory, file), "utf8"), text);
        assert(!JSON.stringify(chained).includes(text));
      }
      evidence = sequence;
      const ordered = await runProgramRepairClient(
        ["repair-inspect", ...args],
        config,
        launch,
        root,
      );
      const indexText = await readFile(join(ordered.directory, ordered.pageIndex.file), "utf8");
      assert.equal(textSha256(indexText), ordered.pageIndex.sha256);
      const index = JSON.parse(indexText);
      assert.equal(index.healthy.documents.length, 1);
      assert.equal(index.failed.documents.length, 5);
      assert.equal(index.failed.sequenceSha256, sequence.failed.sequenceSha256);
      for (const { file, sha256 } of index.failed.documents)
        assert.equal(textSha256(await readFile(join(ordered.directory, file), "utf8")), sha256);
      assert(!JSON.stringify(ordered).includes(sequence.failed.extraDocuments[0].text));
      const replacement = join(opened.directory, "replacement.js");
      const send = () =>
        runProgramRepairClient(["repair-apply", ...args, ready.caseId], config, launch, root);
      await symlink(join(opened.directory, "program.js"), replacement);
      await assert.rejects(send);
      await rm(replacement);
      await writeFile(replacement, source, { mode: 0o600 });
      assert.deepEqual(await send(), applied);
      for (const original of [
        "program.js",
        "healthy.html",
        "failed.html",
        "healthy-linked.txt",
        "failed-linked.txt",
        ...current.childDocuments.map(({ file }) => file),
        ...chained.chainDocuments.map(({ file }) => file),
        ordered.pageIndex.file,
        ...index.failed.documents.map(({ file }) => file),
      ])
        await assert.rejects(readFile(join(opened.directory, original)), { code: "ENOENT" });
      assert.equal(await readFile(replacement, "utf8"), source);
      assert.deepEqual(await send(), applied);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("only explicit paired apply sends the private verifier and accepts its exact receipt", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paired-repair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = artifact('function parse(){return {status:"withheld"}}');
  const verification =
    'function parse(input){return {status:"confirmed",editionYear:input.editionYear}}';
  const pair = { ...apply, verification };
  const receipt = { ...applied, verificationSha256: textSha256(verification) };
  const respond = (body) => () => ({ status: 0, stdout: JSON.stringify(body) });
  const launch = (_, __, { input }) => {
    const request = JSON.parse(input);
    const check = request.operation === inspectProgramRepair;
    assert.deepEqual(request, check ? inspect : pair);
    const reply = check ? { ...ready, verification: original } : receipt;
    return respond(relayLineupRequest(request, respond(reply)))();
  };
  const opened = await runProgramRepairClient(["repair-inspect", ...args], config, launch, root);
  assert.equal(opened.verificationSha256, original.sha256);
  assert(!JSON.stringify(opened).includes(original.text));
  const file = (name) => join(opened.directory, name);
  assert.equal(await readFile(file("verification.js"), "utf8"), original.text);
  await writeFile(file("replacement.js"), source, { mode: 0o600 });
  const send = () =>
    runProgramRepairClient(["repair-apply", ...args, ready.caseId, "--pair"], config, launch, root);
  const replacement = file("replacement-verification.js");
  await assert.rejects(send);
  await symlink(file("verification.js"), replacement);
  await assert.rejects(send);
  await rm(replacement);
  await writeFile(replacement, verification, { mode: 0o600 });
  assert.deepEqual(await send(), receipt);
  await assert.rejects(readFile(file("verification.js")), { code: "ENOENT" });
  assert.deepEqual(await send(), receipt);
  for (const bad of [
    applied,
    { ...receipt, verificationSha256: original.sha256 },
    { ...receipt, programSha256: original.sha256 },
  ])
    assert.throws(() => relayLineupRequest(pair, respond(bad)));
  assert.throws(() => relayLineupRequest(apply, respond(receipt)));
  for (const value of ["", "  ", "\0", "\ud800", "é".repeat(262145), null, 1])
    assert(!validProgramRepairRequest({ ...apply, verification: value }));
  assert(!validProgramRepairRequest({ ...pair, authorityAuditId: "other" }));
  for (const invalid of [{ ...original, text: source }, artifact("x".repeat(524289))])
    assert.throws(() => relayLineupRequest(inspect, respond({ ...ready, verification: invalid })));
  const prompt = eventPrompt(event, "/runbooks/importer");
  for (const part of [
    "verification.js",
    "replacement-verification.js",
    "--pair",
    "replacementUnproven",
    "originalFailure resourceLimit",
    "specific change",
    "terminalMessage verbatim",
  ])
    assert(prompt.includes(part));
});

test("repair envelopes fit escaped pages and both guarded execution passes", () => {
  const request = { ...apply, verification: source };
  const receipt = { ...applied, verificationSha256: textSha256(source) };
  const paired = {
    ...request,
    source: "\u0001".repeat(524288),
    verification: "\u0002".repeat(524288),
  };
  assert(validProgramRepairRequest(paired));
  assert(Buffer.byteLength(JSON.stringify(paired)) <= REPAIR_REQUEST_BYTES);
  assert(REPAIR_REQUEST_BYTES <= RECIPE_REQUEST_BYTES);
  assert(RECIPE_REQUEST_BYTES > 6 * PROGRAM_INPUT_BYTES);
  const result = executeProgramRepair("/usr/bin/ssh", [], request, (_, __, client) => {
    const reply = relayLineupRequest(request, (_, __, relay) => {
      assert(REPAIR_HTTP_MS >= 10 * PROGRAM_WALL_MS + 4 * PROGRAM_TRANSACTION_MS);
      assert(relay.timeout > REPAIR_HTTP_MS);
      assert(client.timeout > relay.timeout);
      return { status: 0, stdout: JSON.stringify(receipt) };
    });
    return { status: 0, stdout: JSON.stringify(reply) };
  });
  assert.equal(result.verificationSha256, receipt.verificationSha256);
  const escaped = artifact("\u0001".repeat(300_000));
  const sample = pages(
    escaped,
    [1, 2].map((i) => ({ ...page(i), ...escaped })),
  );
  const response = { ...sequence, healthy: sample, failed: sample };
  const inspected = executeProgramRepair("/usr/bin/ssh", [], inspect, (_, __, client) => {
    const reply = relayLineupRequest(inspect, (_, __, relay) => {
      const stdout = repairResponseJson(response);
      assert(Buffer.byteLength(stdout) <= relay.maxBuffer);
      return { status: 0, stdout };
    });
    const stdout = repairResponseJson(reply);
    assert(Buffer.byteLength(stdout) <= client.maxBuffer);
    return { status: 0, stdout };
  });
  assert.equal(inspected.failed.sequenceSha256, sample.sequenceSha256);
});

test("repair transport decodes canonical UTF-8 before checking each digest and byte limit", () => {
  const text = "\uFEFF" + "\0".repeat(5000) + "🎼";
  const sample = artifact(text);
  const wire = JSON.parse(repairResponseJson({ ...ready, healthy: sample }));
  const encoded = wire.healthy.text;
  assert.equal(typeof encoded.utf8Base64, "string");
  const receive = () =>
    relayLineupRequest(inspect, () => ({ status: 0, stdout: JSON.stringify(wire) }));
  assert.equal(receive().healthy.text, text);
  assert.throws(() => repairArtifactText(encoded, Buffer.byteLength(text) - 1));
  assert.throws(() => repairArtifactText({ utf8Base64: "/w==" }));
  assert.throws(() => repairArtifactText({ utf8Base64: encoded.utf8Base64 + "!" }));
  wire.healthy.sha256 = "0".repeat(64);
  assert.throws(receive);
});

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eventPrompt, receiveEvent } from "../scripts/import-event-receiver.mjs";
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
    artifact("x".repeat(524289)),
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
      fetch: async () => Response.json({ ready: true }),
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
      let evidence = linkedReady;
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
      ])
        await assert.rejects(readFile(join(opened.directory, original)), { code: "ENOENT" });
      assert.equal(await readFile(replacement, "utf8"), source);
      assert.deepEqual(await send(), applied);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { runAdmissionClient } from "../scripts/admission-review-client.mjs";
import { readAdmissionRequest } from "../scripts/admission-review-command.mjs";
import { relayAdmissionRequest } from "../scripts/admission-review-relay.mjs";
import { receiveEvent } from "../scripts/import-event-receiver.mjs";

const event = {
  kind: "recipe",
  profile: "admission",
  notice: "review",
  eventId: "a".repeat(64),
  sourceId: "fixture-source",
  editionId: "fixture-edition",
  attemptId: "30c0e662-43b0-4bac-9ba9-b7036f13e113",
  candidateId: "fixture-candidate",
  captureId: "30c0e662-43b0-4bac-9ba9-b7036f13e114",
  generation: 3,
  manifestSha256: "b".repeat(64),
};
const eventArgs = [
  event.eventId,
  event.sourceId,
  event.editionId,
  event.attemptId,
  event.candidateId,
  event.captureId,
  String(event.generation),
  event.manifestSha256,
];
const inspect = { operation: "inspectAdmissionEvent", event };
const decisionSha256 = "f".repeat(64);
const approve = { operation: "approveAdmissionEvent", event, decisionSha256 };
const approved = {
  status: "approved",
  auditId: "audit_1",
  publicationId: "pub_1",
  decisionSource: "admissionEvent",
};
const client = {
  target: "festival-radar-admission@example.test",
  identityFile: "/keys/admission",
  knownHostsFile: "/etc/loud-weekend/admission-known-hosts",
};
const reply = (value, status = 0) => ({ status, stdout: JSON.stringify(value) });
const envelope = (value) => Readable.from([Buffer.from(JSON.stringify(value))]);

test("admission dispatch wire requires the full exact review scope", () => {
  assert.equal(validDispatchEvent(event), true);
  for (const invalid of [
    { ...event, generation: 0 },
    { ...event, editionId: undefined },
    { ...event, captureId: undefined },
    { ...event, manifestSha256: "a" },
    { ...event, operation: "approve" },
    { ...event, notice: "parser_error" },
    { ...event, profile: "lineup" },
  ]) {
    assert.equal(validDispatchEvent(invalid), false);
  }
});

test("an already concluded event stays quiet on first inspection without losing exact retry receipts", () => {
  const held = { status: "blocked", reason: "evidenceUncertain", auditId: "hold_1" };
  const normalized = (action, result) =>
    runAdmissionClient(
      [action, ...eventArgs, ...(action === "inspect" ? [] : [decisionSha256])],
      client,
      () => reply(result),
    );
  const rejection = { status: "blocked", reason: "candidateRejected" };
  const administrator = { ...approved, decisionSource: "administrator" };
  for (const [action, result] of [
    ["inspect", rejection],
    ["inspect", held],
    ["inspect", approved],
    ["inspect", { ...approved, publicationId: null }],
    ["inspect", administrator],
    ["approve", rejection],
    ["approve", held],
    ["approve", administrator],
    ["hold", approved],
  ]) {
    const observed = normalized(action, result);
    assert.deepEqual(
      observed,
      { ...result, noReply: true },
      `${action} ${result.reason ?? result.status}`,
    );
  }
  const hold = normalized("hold", held);
  assert.match(hold.terminalMessage, /Причина evidenceUncertain\. Аудит hold_1\./);
  assert.deepEqual(normalized("hold", held), hold);
  const approval = normalized("approve", approved);
  assert.match(approval.terminalMessage, /Публикация pub_1.*Аудит audit_1/);
  assert.deepEqual(normalized("approve", approved), approval);
  assert.match(
    normalized("inspect", { status: "blocked", reason: "dateCorrectionConfirmationRequired" })
      .terminalMessage,
    /Причина dateCorrectionConfirmationRequired/,
  );
  assert.throws(
    () => normalized("hold", { status: "blocked", reason: "evidenceUncertain" }),
    /Invalid admission review response/,
  );
});

test("the admission command carries only the exact event and decision through the fixed relay", async () => {
  const document = {
    stepId: "home",
    url: "https://example.test/",
    observedAt: "2026-12-09T15:00:00.000Z",
    documentSha256: "c".repeat(64),
  };
  const ready = {
    status: "ready",
    editionYear: 2027,
    decisionSha256,
    documents: [document],
    observation: {
      homepage: {
        stepId: document.stepId,
        documentSha256: document.documentSha256,
        startDate: "2027-08-26",
        endDate: "2027-08-29",
      },
      link: { outcome: "absent", parentDocumentSha256: document.documentSha256 },
    },
    products: [],
    changes: [],
  };
  const requests = [];
  function launch(program, args, options) {
    assert.equal(program, "/usr/bin/ssh");
    assert.equal(args.at(-2), client.target);
    assert.equal(args.at(-1), "festival-admission-review");
    assert(args.includes("StrictHostKeyChecking=yes"));
    assert(args.includes("ClearAllForwardings=yes"));
    const request = JSON.parse(options.input);
    requests.push(request);
    const result = relayAdmissionRequest(request, (remoteProgram, remoteArgs, remoteOptions) => {
      assert.equal(remoteProgram, process.execPath);
      assert.match(remoteArgs[0], /admin-operator\.mjs$/);
      assert.deepEqual(remoteArgs.slice(1), ["POST", "/api/admin/importer-recipes/"]);
      assert.deepEqual(JSON.parse(remoteOptions.input), request);
      return reply(request.operation === "inspectAdmissionEvent" ? ready : approved);
    });
    return reply(result);
  }
  assert.deepEqual(runAdmissionClient(["inspect", ...eventArgs], client, launch), ready);
  const terminal = runAdmissionClient(["approve", ...eventArgs, decisionSha256], client, launch);
  assert.match(terminal.terminalMessage, /Публикация pub_1.*fixture-candidate.*Аудит audit_1/);
  assert.deepEqual(requests, [inspect, approve]);
  assert.deepEqual(await readAdmissionRequest(envelope(approve)), approve);
  for (const payload of [
    { ...approve, operation: "approveLinkedAdmission" },
    { ...approve, confirmDateCorrection: true },
    { ...approve, event: { ...event, profile: "lineup" } },
    { ...approve, decisionSha256: "bad" },
  ])
    await assert.rejects(readAdmissionRequest(envelope(payload)), /Invalid admission/);
  await assert.rejects(
    readAdmissionRequest(envelope({ ...approve, extra: "x".repeat(2048) })),
    /too large/,
  );
  assert.throws(() =>
    relayAdmissionRequest(inspect, () =>
      reply({
        ...ready,
        observation: {
          ...ready.observation,
          homepage: { ...ready.observation.homepage, endDate: "2028-08-29" },
        },
      }),
    ),
  );
});

test("the receiver routes one verified terminal result to its configured Telegram topic", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "admission-event-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const receiver = {
    stateDir: join(dir, "state"),
    apiConfig: join(dir, "api.json"),
    agentId: "fixture-agent",
    sessionKey: "fixture-topic",
    runbook: "/fixed/runbook",
    to: "fixture-chat",
    threadId: "17",
    accountId: "fixture-account",
    admissionReviewTool: true,
  };
  await writeFile(
    receiver.apiConfig,
    JSON.stringify({ baseUrl: "https://example.test", token: "fixture" }),
  );
  const delivered = [];
  const submit = async (params) => {
    assert.equal(params.idempotencyKey, "festival-import-" + event.eventId);
    assert(params.message.includes("admission-review-client.mjs inspect " + eventArgs.join(" ")));
    assert.match(params.message, /decisionSha256/);
    assert.match(params.message, /noReply: true, reply NO_REPLY and send nothing else/);
    assert.match(params.message, /copy terminalMessage exactly as the normal final reply/);
    assert.doesNotMatch(params.message, /lineup-review-client|organizer-review-client/);
    assert.equal(params.deliver, true);
    const result = runAdmissionClient(["approve", ...eventArgs, decisionSha256], client, () =>
      reply({ ...approved, publicationId: null }),
    );
    // The test double acts as Gateway and Telegram. Admission and delivery still have distinct IDs.
    delivered.push({
      chatId: params.to,
      threadId: params.threadId,
      accountId: params.replyAccountId,
      message: result.terminalMessage,
      messageId: "telegram-message-fixture",
    });
    assert.equal(params.channel, "telegram");
    return { runId: "admission-run-fixture", status: "accepted" };
  };
  const deps = {
    fetch: async (url) => {
      assert.deepEqual(JSON.parse(url.searchParams.get("event")), event);
      return Response.json({ ready: true });
    },
    admissionToolAvailable: async () => true,
    organizerToolAvailable: () => assert.fail("Wrong review lane"),
    lineupToolAvailable: () => assert.fail("Wrong review lane"),
    submit,
  };
  const acknowledged = { eventId: event.eventId, status: "accepted" };
  assert.deepEqual(await receiveEvent(event, receiver, deps), acknowledged);
  assert.deepEqual(await receiveEvent(event, receiver, deps), acknowledged);
  assert.deepEqual(delivered, [
    {
      chatId: receiver.to,
      threadId: receiver.threadId,
      accountId: receiver.accountId,
      message:
        "Проверка данных о билетах завершена без изменений. Кандидат fixture-candidate. Аудит audit_1.",
      messageId: "telegram-message-fixture",
    },
  ]);
  const receipt = JSON.parse(
    await readFile(join(receiver.stateDir, event.eventId + ".json"), "utf8"),
  );
  assert.equal(receipt.gatewayRunId, "admission-run-fixture");
  assert.equal(receipt.messageId, undefined);
  const held = runAdmissionClient(
    ["hold", ...eventArgs, decisionSha256],
    client,
    (_program, _args, options) => {
      assert.deepEqual(JSON.parse(options.input), { ...approve, operation: "holdAdmissionEvent" });
      return reply({ status: "blocked", reason: "evidenceUncertain", auditId: "hold_1" });
    },
  );
  assert.match(held.terminalMessage, /Причина evidenceUncertain\. Аудит hold_1\./);
  for (const [result, output] of [
    [{ status: "blocked", reason: "dateCorrectionConfirmationRequired" }, /Причина dateCorrection/],
    [{ ...approved, decisionSource: "administrator" }, undefined],
    [{ status: "blocked", reason: "captureExpired" }, undefined],
  ]) {
    const { terminalMessage } = runAdmissionClient(
      ["approve", ...eventArgs, decisionSha256],
      client,
      () => reply(result),
    );
    if (output) assert.match(terminalMessage, output);
    else assert.equal(terminalMessage, undefined);
  }
});

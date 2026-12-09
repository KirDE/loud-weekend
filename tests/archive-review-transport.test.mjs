import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { runArchiveClient } from "../scripts/archive-review-client.mjs";
import { readArchiveRequest } from "../scripts/archive-review-command.mjs";
import { relayArchiveRequest } from "../scripts/archive-review-relay.mjs";
import { receiveEvent } from "../scripts/import-event-receiver.mjs";

const reference = { eventId: "a".repeat(64), sourceId: "fixture-source" };
const event = {
  ...reference,
  kind: "recipe",
  notice: "review",
  profile: "archive",
  attemptId: randomUUID(),
  candidateId: "initial-candidate",
};
const ready = {
  status: "ready",
  ...reference,
  candidateId: "current-candidate",
  attemptId: randomUUID(),
  captureId: randomUUID(),
  editionId: "fixture-edition",
  editionYear: 2027,
  revision: 1,
  generation: 3,
  manifestSha256: "b".repeat(64),
  documentSha256: "c".repeat(64),
  proofSha256: "d".repeat(64),
  sourceUrl: "https://example.test/",
  observedAt: "2026-12-09T15:00:00.000Z",
  reason: "heroUnproven",
};
const held = {
  status: "held",
  ...reference,
  candidateId: "current-candidate",
  auditId: "hold-1",
  reason: "evidenceUncertain",
};
const inspect = { operation: "inspectArchiveEvent", case: reference };
const hold = { operation: "holdArchiveEvent", case: reference, proofSha256: ready.proofSha256 };
const args = [reference.eventId, reference.sourceId];
const config = {
  target: "festival-radar-archive@example.test",
  identityFile: "/keys/archive",
  knownHostsFile: "/etc/loud-weekend/archive-known-hosts",
};
const reply = (value, status = 0) => ({ status, stdout: JSON.stringify(value) });
const envelope = (value) => Readable.from([Buffer.from(JSON.stringify(value))]);

test("archive reverse command admits only the stable scoped inspect and exact hold", async () => {
  assert.deepEqual(await readArchiveRequest(envelope(inspect)), inspect);
  assert.deepEqual(await readArchiveRequest(envelope(hold)), hold);
  for (const invalid of [
    { ...hold, operation: "reject" },
    { ...hold, operation: "approveLineupEvent" },
    { ...hold, reason: "client-supplied" },
    { ...hold, case: { ...reference, candidateId: event.candidateId } },
    { ...hold, proofSha256: "invalid" },
    { ...inspect, case: event },
    { ...inspect, case: { ...reference, sourceId: "bad;argument" } },
  ]) {
    await assert.rejects(
      () => readArchiveRequest(envelope(invalid)),
      /Invalid archive review request/,
    );
    assert.throws(() =>
      relayArchiveRequest(invalid, () => assert.fail("Unexpected operator call")),
    );
  }
  await assert.rejects(() => readArchiveRequest(envelope("x".repeat(2049))), /too large/);
  assert.throws(() =>
    runArchiveClient(["reject", ...args], config, () => assert.fail("Unexpected SSH")),
  );
  assert.throws(() =>
    runArchiveClient(
      ["inspect", ...args],
      {
        ...config,
        target: "festival-radar-admission@example.test",
      },
      () => assert.fail("Unexpected SSH"),
    ),
  );
  const launch = (command, argv, options) => {
    assert.equal(command, "/usr/bin/ssh");
    assert.equal(argv.at(-1), "festival-archive-review");
    assert(argv.includes("StrictHostKeyChecking=yes"));
    assert(argv.includes("IdentityAgent=none"));
    assert.deepEqual(JSON.parse(options.input), inspect);
    return reply(ready);
  };
  assert.deepEqual(runArchiveClient(["inspect", ...args], config, launch), ready);
  assert.deepEqual(
    relayArchiveRequest(hold, (command, argv, options) => {
      assert.equal(command, process.execPath);
      assert.match(argv[0], /admin-operator\.mjs$/);
      assert.deepEqual(argv.slice(1), ["POST", "/api/admin/importer-recipes/"]);
      assert.deepEqual(JSON.parse(options.input), hold);
      return reply(held);
    }),
    held,
  );
});

test("archive tool returns the audited handoff once and bounded exact retries stay reconcilable", () => {
  assert.deepEqual(
    runArchiveClient(["inspect", ...args], config, () => reply(held)),
    {
      ...held,
      noReply: true,
    },
  );
  const afterHold = () =>
    runArchiveClient(["hold", ...args, ready.proofSha256], config, () => reply(held));
  assert.match(afterHold().terminalMessage, /руководителю проекта.*Аудит hold-1\./);
  assert.deepEqual(afterHold(), afterHold());
  for (const reason of ["candidateRejected", "eventMismatch", "captureExpired"]) {
    assert.equal(
      runArchiveClient(["inspect", ...args], config, () => reply({ status: "blocked", reason }))
        .noReply,
      true,
    );
  }
  assert.equal(
    runArchiveClient(["hold", ...args, ready.proofSha256], config, () =>
      reply({ status: "blocked", reason: "archiveProofChanged" }),
    ).inspectAgain,
    true,
  );
  for (const invalid of [
    { ...ready, sourceId: "other-source" },
    { ...ready, eventId: "7".repeat(64) },
    { ...ready, pageBody: "unexpected" },
    { ...ready, manifestSha256: "bad" },
    { ...held, auditId: "bad audit" },
  ])
    assert.throws(() => runArchiveClient(["inspect", ...args], config, () => reply(invalid)));
});

test("archive receiver opts into the exact hold tool and remembers the configured topic run", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "archive-tool-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const apiConfig = join(scratch, "api-config.json");
  await writeFile(
    apiConfig,
    JSON.stringify({ baseUrl: "https://example.test/", token: "fixture-only" }),
  );
  const receiver = {
    archiveReviewTool: true,
    apiConfig,
    stateDir: join(scratch, "state"),
    runbook: "/fixture-runbook",
    agentId: "fixture-agent",
    threadId: "fixture-topic",
    to: "fixture-chat",
    accountId: "fixture-account",
  };
  let submissions = 0;
  const deps = {
    archiveToolAvailable: async () => true,
    fetch: async (target) => {
      assert.deepEqual(JSON.parse(target.searchParams.get("event")), event);
      return Response.json({ ready: true });
    },
    submit: async (params) => {
      submissions++;
      assert.equal(params.idempotencyKey, "festival-import-" + reference.eventId);
      assert.equal(params.threadId, receiver.threadId);
      assert.equal(params.to, receiver.to);
      assert.equal(params.replyAccountId, receiver.accountId);
      assert.match(params.message, /archive-review-client\.mjs inspect/);
      assert.match(params.message, /proofSha256/);
      assert.match(params.message, /normal final reply/);
      assert.doesNotMatch(params.message, /initial-candidate/);
      return { status: "accepted", runId: "archive-run" };
    },
  };
  const accepted = { eventId: reference.eventId, status: "accepted" };
  assert.deepEqual(await receiveEvent(event, receiver, deps), accepted);
  assert.deepEqual(await receiveEvent(event, receiver, deps), accepted);
  assert.equal(submissions, 1);
  const receipt = JSON.parse(
    await readFile(join(receiver.stateDir, event.eventId + ".json"), "utf8"),
  );
  assert.equal(receipt.gatewayRunId, "archive-run");

  const obsoleteState = join(scratch, "obsolete");
  const obsolete = await receiveEvent(
    event,
    { ...receiver, stateDir: obsoleteState },
    {
      archiveToolAvailable: async () => assert.fail("Unexpected capability lookup"),
      fetch: async () => Response.json({ ready: false, obsolete: true }),
      submit: async () => assert.fail("Unexpected Gateway call"),
    },
  );
  assert.equal(obsolete.status, "obsolete");
});

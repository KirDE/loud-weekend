import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { receiveEvent } from "../scripts/import-event-receiver.mjs";
import { runLineupClient } from "../scripts/lineup-review-client.mjs";
import { readLineupRequest } from "../scripts/lineup-review-command.mjs";
import { relayLineupRequest } from "../scripts/lineup-review-relay.mjs";
import { validOrganizerRequest } from "../scripts/organizer-review-command.mjs";

const event = {
  kind: "recipe",
  profile: "lineup",
  notice: "review",
  eventId: "a".repeat(64),
  sourceId: "source_1",
  attemptId: "34b1ab24-1d97-4cc7-9724-0318cc2e723a",
  candidateId: "candidate_1",
};
const eventArgs = [event.eventId, event.sourceId, event.attemptId, event.candidateId];
const proofSha256 = "f".repeat(64);
const binding = { editionId: "edition_1", editionYear: 2027, revision: 1, generation: 1 };
const proof = {
  captureId: "capture_1",
  manifestSha256: "b".repeat(64),
  sourceUrl: "https://example.test/2027",
  observedAt: "2026-12-09T01:00:00.000Z",
  documentSha256: "c".repeat(64),
  startDate: "2027-08-20",
  endDate: "2027-08-22",
  creditCount: 31,
  action: "additions",
  additions: [{ artistId: "artist_1", billingText: "Sound & Echo" }],
  proofSha256,
};
const config = {
  target: "festival-radar-lineup@example.test",
  identityFile: "/keys/lineup",
  knownHostsFile: "/etc/loud-weekend/lineup-known-hosts",
};
const inspect = { operation: "inspectLineupEvent", event };
const approve = { operation: "approveLineupEvent", event, proofSha256 };
const approved = {
  status: "approved",
  auditId: "audit_1",
  publicationId: "publication_1",
  decisionSource: "lineupEvent",
};
const reply = (body, status = 0) => ({ status, stdout: JSON.stringify(body) });
const input = (value) => Readable.from([Buffer.from(JSON.stringify(value))]);

test("the separate lineup key and command carry exact IDs and the inspected proof digest", () => {
  const ready = { status: "ready", binding, proof };
  const requests = [];
  function launch(program, args, options) {
    assert.equal(program, "/usr/bin/ssh");
    assert.deepEqual(args.slice(-4), [
      "-i",
      config.identityFile,
      config.target,
      "festival-lineup-review",
    ]);
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.ok(args.includes("ClearAllForwardings=yes"));
    assert.ok(args.includes("IdentityAgent=none"));
    assert.equal(args.includes(proof.additions[0].billingText), false);
    const request = JSON.parse(options.input);
    requests.push(request);
    return reply(request.operation === "inspectLineupEvent" ? ready : approved);
  }
  assert.deepEqual(runLineupClient(["inspect", ...eventArgs], config, launch), ready);
  assert.deepEqual(
    runLineupClient(["approve", ...eventArgs, proofSha256], config, launch),
    approved,
  );
  assert.deepEqual(requests, [inspect, approve]);
  assert.throws(() => runLineupClient(["approve", ...eventArgs], config, launch), /Invalid lineup/);
  assert.throws(() =>
    runLineupClient(
      ["inspect", ...eventArgs],
      { ...config, target: "festival-radar-organizer@example.test" },
      launch,
    ),
  );
  assert.equal(requests.length, 2);
});

test("the lineup relay rejects cross-lane and arbitrary requests and projects trusted receipts", async () => {
  assert.equal(validOrganizerRequest({ operation: "inspectOrganizerEvent", event }), false);
  assert.deepEqual(await readLineupRequest(input(approve)), approve);
  for (const payload of [
    { ...inspect, event: { ...event, profile: "organizer" } },
    { ...inspect, operation: "approveLineup" },
    { ...approve, proofSha256: "stale" },
    { ...approve, intent: { name: "Unexpected content" } },
  ])
    await assert.rejects(readLineupRequest(input(payload)), /Invalid lineup review/);
  await assert.rejects(
    readLineupRequest(input({ ...inspect, extra: "a".repeat(2048) })),
    /too large/,
  );

  const blocked = { status: "blocked", reason: "lineupProofChanged" };
  const result = relayLineupRequest(approve, (program, args, options) => {
    assert.equal(program, process.execPath);
    assert.match(args[0], /admin-operator\.mjs$/);
    assert.deepEqual(args.slice(1), ["POST", "/api/admin/importer-recipes/"]);
    assert.deepEqual(JSON.parse(options.input), approve);
    return reply(blocked, 3);
  });
  assert.deepEqual(result, blocked);
  const resolvedByOperator = { status: "blocked", reason: "attemptNotCurrent" };
  assert.deepEqual(
    relayLineupRequest(approve, () => reply(resolvedByOperator, 3)),
    resolvedByOperator,
  );
  assert.throws(() =>
    relayLineupRequest(approve, () => reply({ ...approved, decisionSource: "administrator" })),
  );
  assert.throws(() =>
    relayLineupRequest(inspect, () =>
      reply({ status: "ready", binding, proof: { ...proof, endDate: "2028-08-22" } }),
    ),
  );
  const unchanged = {
    status: "ready",
    binding,
    proof: { ...proof, action: "noChanges", additions: [] },
  };
  assert.deepEqual(
    relayLineupRequest(inspect, () => reply(unchanged)),
    unchanged,
  );
});

test("the relay and client preserve sealed partial additions without inventing identities", () => {
  const proposed = { billingText: "New & Loud", officialActPath: "/acts/new-loud/", ownerCount: 0 };
  const ready = {
    status: "ready",
    binding,
    proof: { ...proof, coverage: "partial", additions: [...proof.additions, proposed] },
  };
  assert.deepEqual(
    relayLineupRequest(inspect, () => reply(ready)),
    ready,
  );
  assert.deepEqual(
    runLineupClient(["inspect", ...eventArgs], config, () => reply(ready)),
    ready,
  );
  for (const invalid of [
    { ...ready.proof, coverage: undefined },
    { ...ready.proof, additions: [{ ...proposed, artistId: "invented" }] },
    { ...ready.proof, additions: [{ ...proposed, ownerCount: 1 }] },
    { ...ready.proof, additions: [{ ...proposed, officialActPath: "//foreign.test/act" }] },
    { ...ready.proof, additions: [proposed, proposed] },
  ]) {
    assert.throws(() => relayLineupRequest(inspect, () => reply({ ...ready, proof: invalid })));
  }
});

test("lineup admission checks readiness, suppresses replays and separates failures", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lineup-event-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const receiver = {
    stateDir: join(dir, "state"),
    apiConfig: join(dir, "api.json"),
    agentId: "fixture-agent",
    sessionKey: "fixture-topic",
    runbook: "/fixed/runbook",
    to: "fixture-chat",
    threadId: "17",
    accountId: "default",
    lineupReviewTool: true,
    organizerReviewTool: true,
  };
  await writeFile(
    receiver.apiConfig,
    JSON.stringify({ baseUrl: "https://example.test", token: "fixture" }),
  );
  const sent = [];
  let checks = 0;
  function receive(payload, readiness, available = true) {
    return receiveEvent(payload, receiver, {
      fetch: async (url) => {
        assert.deepEqual(JSON.parse(url.searchParams.get("event")), payload);
        return Response.json(readiness);
      },
      lineupToolAvailable: async () => {
        checks++;
        return available;
      },
      organizerToolAvailable: () =>
        assert.fail("Lineup event must not check the organizer command"),
      submit: async (params) => {
        sent.push(params);
        return { runId: "fixture", status: "accepted" };
      },
    });
  }
  assert.deepEqual(await receive(event, { ready: false, obsolete: true }), {
    eventId: event.eventId,
    status: "obsolete",
  });
  assert.equal(sent.length, 0);
  await receive(event, { ready: true });
  await receive(event, { ready: true });
  await receive({ ...event, eventId: "b".repeat(64) }, { ready: true }, false);
  const { candidateId: _candidateId, ...failure } = event;
  await receive(
    { ...failure, eventId: "c".repeat(64), notice: "recipeEditionDatesMismatch" },
    { ready: true },
  );
  assert.equal(checks, 2);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].idempotencyKey, "festival-import-" + event.eventId);
  assert.equal(sent[0].threadId, receiver.threadId);
  assert.ok(sent[0].message.includes("lineup-review-client.mjs inspect " + eventArgs.join(" ")));
  assert.match(sent[0].message, /proofSha256/);
  assert.match(sent[0].message, /Reply NO_REPLY for an obsolete attempt or administrator receipt/);
  assert.doesNotMatch(sent[0].message, /organizer-review-client/);
  assert.match(sent[1].message, /unavailable scoped lineup review tool/);
  assert.match(sent[2].message, /recipeEditionDatesMismatch/);
  assert.doesNotMatch(sent[2].message, /lineup-review-client/);
});

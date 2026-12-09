import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import {
  runOrganizerClient,
  validOrganizerClientConfig,
} from "../scripts/organizer-review-client.mjs";
import {
  approveOperation,
  inspectOperation,
  readOrganizerRequest,
} from "../scripts/organizer-review-command.mjs";
import { relayOrganizerRequest } from "../scripts/organizer-review-relay.mjs";

const event = {
  kind: "recipe",
  notice: "review",
  eventId: "a".repeat(64),
  sourceId: "source_1",
  attemptId: "34b1ab24-1d97-4cc7-9724-0318cc2e723a",
  candidateId: "candidate_1",
};
const eventArgs = [event.eventId, event.sourceId, event.attemptId, event.candidateId];
const intent = {
  captureId: "capture_1",
  manifestSha256: "b".repeat(64),
  name: "Fixture's organizer & friends",
};
const config = {
  target: "festival-radar-organizer@example.test",
  identityFile: "/keys/organizer",
  knownHostsFile: "/etc/loud-weekend/known_hosts",
};
const inspect = { operation: inspectOperation, event };
const approve = { operation: approveOperation, event, intent };
const ready = {
  status: "ready",
  intent,
  editionId: "edition_1",
  editionYear: 2027,
  revision: 1,
  generation: 1,
  organizerEvidence: {
    sourceUrl: "https://example.test/official",
    observedAt: "2026-12-09T01:00:00.000Z",
    documentSha256: "d".repeat(64),
    location: {
      stepId: "terms",
      section: "main",
      valueLocation: "main > p",
      editionLocation: "header",
      observedYears: [2027],
    },
    interval: { startDate: "2027-07-01", endDate: "2027-07-04", selector: "time" },
    excerpt: "Organiser refers to Fixture's organizer & friends",
  },
};
const approved = {
  status: "approved",
  auditId: "audit_1",
  publicationId: null,
  decisionSource: "organizerEvent",
};
const approveArgs = ["approve", ...eventArgs, intent.captureId, intent.manifestSha256];
const reply = (body, status = 0) => ({ status, stdout: JSON.stringify(body) });

test("reverse client pins only its dedicated key and builds exact approval from the sealed lookup", () => {
  const requests = [];
  const launch = (program, args, options) => {
    assert.equal(program, "/usr/bin/ssh");
    assert.deepEqual(args.slice(-4), [
      "-i",
      config.identityFile,
      config.target,
      "festival-organizer-review",
    ]);
    assert.deepEqual(args.slice(0, 3), ["-F", "/dev/null", "-T"]);
    for (const flag of [
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "GlobalKnownHostsFile=/dev/null",
      "UserKnownHostsFile=" + config.knownHostsFile,
      "ClearAllForwardings=yes",
      "IdentityAgent=none",
      "IdentitiesOnly=yes",
    ]) {
      assert.equal(args.includes(flag), true, flag);
    }
    assert.equal(
      args.some((arg) => arg.includes(intent.name)),
      false,
    );
    requests.push(JSON.parse(options.input));
    return reply(requests.length === 1 ? ready : approved);
  };
  assert.deepEqual(runOrganizerClient(approveArgs, config, launch), approved);
  assert.deepEqual(requests, [inspect, approve]);
});

test("reverse client recovers an exact receipt and refuses mismatched or unavailable proof", () => {
  const calls = [];
  const terminal = (program, args, { input }) => {
    calls.push(JSON.parse(input));
    return reply(calls.length === 1 ? { ...ready, ...approved } : approved);
  };
  assert.deepEqual(runOrganizerClient(approveArgs, config, terminal), approved);
  assert.deepEqual(calls, [inspect, approve]);

  for (const proof of [
    { ...intent, captureId: "capture_2" },
    { ...intent, manifestSha256: "c".repeat(64) },
  ]) {
    const changed = (_program, _args, { input }) => {
      assert.deepEqual(JSON.parse(input), inspect);
      return reply({ ...ready, intent: proof });
    };
    assert.deepEqual(runOrganizerClient(approveArgs, config, changed), {
      status: "blocked",
      reason: "sealedIntentChanged",
    });
  }
  assert.throws(
    () => runOrganizerClient(approveArgs, config, () => ({ status: 255 })),
    /unavailable/,
  );
});

test("reverse client rejects generic commands, shell characters and unpinned configurations", () => {
  const launch = () => assert.fail("Rejected input must not reach SSH");
  for (const args of [
    ["select", ...eventArgs],
    ["inspect", ...eventArgs, "extra"],
    ["inspect", event.eventId, "$(other-command)", event.attemptId, event.candidateId],
    ["approve", ...eventArgs, intent.captureId, "-oProxyCommand=outside"],
  ]) {
    assert.throws(
      () => runOrganizerClient(args, config, launch),
      /Invalid organizer review command/,
    );
  }
  for (const contents of [
    { ...config, target: "root@example.test" },
    { ...config, target: "festival-radar-organizer@example.test -v" },
    { ...config, identityFile: "/keys/../unrelated" },
    { ...config, knownHostsFile: "known_hosts" },
    { ...config, command: "unrelated" },
  ]) {
    assert.equal(validOrganizerClientConfig(contents), false);
    assert.throws(
      () => runOrganizerClient(["inspect", ...eventArgs], contents, launch),
      /Invalid organizer review configuration/,
    );
  }
});

test("relay only invokes the fixed admin route after bounded organizer command validation", async () => {
  const input = (value) => Readable.from([Buffer.from(JSON.stringify(value))]);
  assert.deepEqual(await readOrganizerRequest(input(inspect)), inspect);
  assert.deepEqual(await readOrganizerRequest(input(approve)), approve);
  await assert.rejects(readOrganizerRequest(Readable.from([Buffer.alloc(2049)])), /too large/);
  await assert.rejects(readOrganizerRequest(Readable.from([Buffer.from([0xc3, 0x28])])), /utf-8/i);
  for (const request of [
    { operation: "approveOrganizer", event, intent },
    { operation: "select", event },
    { ...inspect, path: "/api/admin/" },
    { ...inspect, event: { ...event, kind: "repair" } },
    { ...inspect, event: { ...event, notice: "parser_error" } },
    { ...approve, intent: { ...intent, actorId: "someone-else" } },
  ]) {
    await assert.rejects(readOrganizerRequest(input(request)), /Invalid organizer review request/);
    assert.throws(
      () =>
        relayOrganizerRequest(request, () => assert.fail("Rejected input must not reach operator")),
      /Invalid organizer review request/,
    );
  }

  const blocked = { status: "blocked", reason: "attemptNotCurrent" };
  const result = relayOrganizerRequest(inspect, (program, args, options) => {
    assert.equal(program, process.execPath);
    assert.match(args[0], /[\\/]admin-operator\.mjs$/);
    assert.deepEqual(args.slice(1), ["POST", "/api/admin/importer-recipes/"]);
    assert.deepEqual(JSON.parse(options.input), inspect);
    assert.equal(options.stdio[2], "ignore");
    return reply(blocked, 3);
  });
  assert.deepEqual(result, blocked);
  const extra = {
    ...ready,
    privateValue: "outside contract",
    organizerEvidence: {
      ...ready.organizerEvidence,
      extraClaim: "outside contract",
      location: { ...ready.organizerEvidence.location, capturedBody: "outside contract" },
    },
  };
  assert.deepEqual(
    relayOrganizerRequest(inspect, () => reply(extra)),
    ready,
  );
  assert.throws(() =>
    relayOrganizerRequest(inspect, () => reply({ error: "private rejection" }, 3)),
  );
});

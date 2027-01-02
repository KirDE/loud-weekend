import { PROGRAM_HTTP_MS } from "../lib/ingestion/program-budgets.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { validDateRequest } from "../scripts/date-review-command.mjs";
import { eventPrompt } from "../lib/ingestion/import-event-instructions.ts";
import { agentReply } from "./support/import-agent.mjs";
import { receiveEvent } from "../scripts/import-event-receiver.mjs";
import { runDateReviewClient, runLineupClient } from "../scripts/lineup-review-client.mjs";
import { readLineupRequest } from "../scripts/lineup-review-command.mjs";
import { relayLineupRequest } from "../scripts/lineup-review-relay.mjs";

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

const dateEvent = {
  ...event,
  profile: "dates",
  editionId: "edition_1",
  captureId: "0cadee23-2e32-48bd-873b-1951313f5bfc",
  generation: 1,
  manifestSha256: "b".repeat(64),
};
const dateArgs = [
  ...eventArgs,
  dateEvent.editionId,
  dateEvent.captureId,
  String(dateEvent.generation),
  dateEvent.manifestSha256,
];
const dateReady = {
  status: "ready",
  binding: { ...binding, festivalSlug: "festival" },
  intent: {
    captureId: dateEvent.captureId,
    manifestSha256: dateEvent.manifestSha256,
    decisionSha256: proofSha256,
  },
  before: { startDate: "2027-08-19", endDate: "2027-08-22" },
  observation: {
    url: proof.sourceUrl,
    observedAt: proof.observedAt,
    documentSha256: proof.documentSha256,
    startDate: proof.startDate,
    endDate: proof.endDate,
    primaryStatement: "Festival 2027: 20–22 August",
    stepId: "entry",
  },
  witnesses: [
    { kind: "visible", selector: ".dates", statement: "Festival 2027: 20–22 August" },
    { kind: "title", selector: "head > title", statement: "20–22 August — Festival 2027" },
  ],
  changes: [
    {
      field: "startDate",
      kind: "date_changed",
      before: "2027-08-19",
      after: "2027-08-20",
      reviewRequired: true,
    },
  ],
  requiresDateCorrection: true,
};

test("the restricted reverse command carries date proof and a separate affirmative decision", () => {
  assert.equal(validDispatchEvent(dateEvent), true);
  assert.equal(validDispatchEvent({ ...dateEvent, notice: "parser_error" }), false);
  assert.equal(validDispatchEvent({ ...dateEvent, year: 2027 }), false);
  const dateApproved = { ...approved, decisionSource: "dateEvent" };
  const requests = [];
  function launch(program, args, options) {
    assert.equal(program, "/usr/bin/ssh");
    assert.equal(args.at(-1), "festival-lineup-review");
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    return reply(
      relayLineupRequest(JSON.parse(options.input), (_node, relayArgs, relayOptions) => {
        assert(relayOptions.timeout > PROGRAM_HTTP_MS);
        assert(options.timeout > relayOptions.timeout);
        assert.deepEqual(relayArgs.slice(1), ["POST", "/api/admin/importer-recipes/"]);
        const request = JSON.parse(relayOptions.input);
        requests.push(request);
        if (request.operation === "inspectDateEvent") return reply(dateReady);
        return request.confirmDateCorrection
          ? reply(dateApproved)
          : reply({ status: "blocked", reason: "dateCorrectionConfirmationRequired" }, 3);
      }),
    );
  }
  assert.deepEqual(runDateReviewClient(["dates-inspect", ...dateArgs], config, launch), dateReady);
  assert.throws(() =>
    runDateReviewClient(["dates-approve", ...dateArgs, proofSha256], config, launch),
  );
  assert.deepEqual(
    runDateReviewClient(
      ["dates-approve", ...dateArgs, proofSha256, "approve-date-fill"],
      config,
      launch,
    ),
    { status: "blocked", reason: "dateCorrectionConfirmationRequired" },
  );
  assert.deepEqual(
    runDateReviewClient(
      ["dates-approve", ...dateArgs, proofSha256, "confirm-date-correction"],
      config,
      launch,
    ),
    dateApproved,
  );
  assert.deepEqual(requests, [
    { operation: "inspectDateEvent", event: dateEvent },
    {
      operation: "approveDateEvent",
      event: dateEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: false,
    },
    {
      operation: "approveDateEvent",
      event: dateEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    },
  ]);
  for (const invalid of [
    { ...dateReady, witnesses: dateReady.witnesses.slice(0, 1) },
    { ...dateReady, before: { ...dateReady.before, startDate: "2027-08-01" } },
    { ...dateReady, intent: { ...dateReady.intent, manifestSha256: "0".repeat(64) } },
    { ...dateReady, requiresDateCorrection: false },
  ]) {
    assert.throws(
      () =>
        relayLineupRequest({ operation: "inspectDateEvent", event: dateEvent }, () =>
          reply(invalid),
        ),
      /Invalid date review/,
    );
  }
  assert.throws(() =>
    relayLineupRequest({ operation: "approveDateInterval", event: dateEvent }, () =>
      assert.fail("Unbounded admin operation escaped the relay"),
    ),
  );
});

test("a current date event uses the opted-in client and one exact Gateway admission", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "date-event-test-"));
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
  };
  await writeFile(
    receiver.apiConfig,
    JSON.stringify({ baseUrl: "https://example.test", token: "fixture" }),
  );
  const sent = [];
  const receive = (payload, ready = true, available = true) =>
    receiveEvent(payload, receiver, {
      fetch: async (url) => {
        assert.deepEqual(JSON.parse(url.searchParams.get("event")), payload);
        return agentReply(url, { ready, obsolete: !ready });
      },
      lineupToolAvailable: async () => available,
      submit: async (params) => {
        sent.push(params);
        return { runId: "date-run", status: "accepted" };
      },
    });
  await assert.rejects(receive(dateEvent), /Date review client temporarily unavailable/);
  receiver.dateReviewTool = true;
  await assert.rejects(
    receive(dateEvent, true, false),
    /Date review client temporarily unavailable/,
  );
  assert.deepEqual(await receive(dateEvent, false), {
    eventId: dateEvent.eventId,
    status: "obsolete",
  });
  assert.equal(sent.length, 0);
  await receive(dateEvent);
  await receive(dateEvent);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].idempotencyKey, "festival-import-" + dateEvent.eventId);
  assert.equal(sent[0].threadId, receiver.threadId);
  assert.ok(sent[0].message.includes("dates-inspect " + dateArgs.join(" ")));
  assert.match(sent[0].message, /both independent official date witnesses/);
  assert.match(sent[0].message, /Never use requiresDateCorrection alone as confirmation/);
  assert.match(sent[0].message, /If uncertain, leave the case pending/);
  assert.match(sent[0].message, /one explicit decision: confirm-date-correction/);
  assert.match(sent[0].message, /normal final reply/);
});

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
      { ...config, target: "festival-radar-other@example.test" },
      launch,
    ),
  );
  assert.equal(requests.length, 2);
});

test("the lineup relay rejects cross-lane and arbitrary requests and projects trusted receipts", async () => {
  assert.deepEqual(await readLineupRequest(input(approve)), approve);
  for (const payload of [
    { ...inspect, event: { ...event, profile: "organizer" } },
    { operation: "inspectOrganizerEvent", event },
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
        return agentReply(url, readiness);
      },
      lineupToolAvailable: async () => {
        checks++;
        return available;
      },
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
  assert.equal(checks, 3);
  assert.equal(sent.length, 3);
  assert.equal(sent[0].idempotencyKey, "festival-import-" + event.eventId);
  assert.equal(sent[0].threadId, receiver.threadId);
  assert.ok(sent[0].message.includes("lineup-review-client.mjs inspect " + eventArgs.join(" ")));
  assert.match(sent[0].message, /proofSha256/);
  assert.match(sent[0].message, /Reply NO_REPLY for an obsolete attempt or administrator receipt/);
  assert.match(sent[1].message, /scoped lineup review tool is unavailable/);
  assert.match(sent[2].message, /recipeEditionDatesMismatch/);
  assert.doesNotMatch(sent[2].message, /lineup-review-client/);
});

test("the camping decision requires its exact event and cannot submit replacement facts", () => {
  const event = { ...dateEvent, profile: "candidate", decision: "camping" };
  const request = { operation: "approveProgramCampingEvent", event, decisionSha256: proofSha256 };
  assert(validDispatchEvent(event));
  assert(validDateRequest(request));
  assert(!validDateRequest({ ...request, facts: [] }));
  assert(!validDateRequest({ ...request, event: { ...event, decision: "rosterAdditions" } }));
  for (const operation of [
    "approveProgramRosterEvent",
    "approveProgramCandidateEvent",
    "holdProgramCandidateEvent",
  ])
    assert(!validDateRequest({ ...request, operation }));
  const prompt = eventPrompt(event, "/fixture/runbook.md");
  assert.match(prompt, /candidate-camping-inspect/);
  assert.match(prompt, /candidate-camping-approve/);
  assert.doesNotMatch(prompt, /candidate-(?:roster|warning)/);
  const unchanged = { ...approved, decisionSource: "candidateEvent", publicationId: null };
  assert.deepEqual(
    runDateReviewClient(["candidate-camping-approve", ...dateArgs, proofSha256], config, () =>
      reply(unchanged),
    ),
    unchanged,
  );
  assert.throws(() =>
    runDateReviewClient(["candidate-roster-approve", ...dateArgs, proofSha256], config, () =>
      reply(unchanged),
    ),
  );
});

test("the edition facts decision covers its own event and returns only a consistent proof", () => {
  const event = { ...dateEvent, profile: "candidate", decision: "editionFacts" };
  const request = { operation: "approveProgramFactsEvent", event, decisionSha256: proofSha256 };
  assert(validDispatchEvent(event));
  assert(validDateRequest(request));
  assert(!validDateRequest({ ...request, observation: {} }));
  assert(!validDateRequest({ ...request, operation: "approveProgramCampingEvent" }));
  assert(!validDateRequest({ ...request, event: { ...event, decision: "camping" } }));
  const prompt = eventPrompt(event, "/fixture/runbook.md");
  assert.match(prompt, /candidate-facts-inspect/);
  assert.match(prompt, /candidate-facts-approve/);
  assert.doesNotMatch(prompt, /candidate-camping/);

  const sourceUrl = "https://www.organizer.example/arrival";
  const description = { en: "Paid shuttle", de: "Kostenpflichtiger Shuttle", ru: "Платный шаттл" };
  const observation = {
    editionId: event.editionId,
    festivalSlug: "fixture",
    editionYear: 2027,
    city: "Town",
    countryCode: "DE",
    organizerHost: "organizer.example",
    sourceUrl,
    checkedOn: "2026-12-20",
    facts: [{ kind: "shuttle", description }],
  };
  const { captureId, manifestSha256, generation, editionId } = event;
  const ready = {
    status: "ready",
    intent: { captureId, manifestSha256, decisionSha256: proofSha256 },
    binding: { editionId, generation, editionYear: 2027, festivalSlug: "fixture", revision: 1 },
    factKind: "arrival",
    observation,
    factsFingerprint: proofSha256,
    requiresFactsApproval: true,
    evidence: {
      field: "arrival",
      sourceUrl,
      observedAt: "2026-12-20T10:00:00.000Z",
      contentHash: proofSha256,
      excerpt: "Organizer arrival guidance",
      adapter: "arrival-guidance-v1",
    },
  };
  const inspect = (proof) =>
    runDateReviewClient(["candidate-facts-inspect", ...dateArgs], config, () => reply(proof));
  assert.deepEqual(inspect(ready), ready);
  const [shuttle] = observation.facts;
  for (const change of [
    { factKind: "overview" },
    {
      factKind: "camping",
      evidence: { ...ready.evidence, field: "camping", adapter: "camping-guidance-v1" },
      observation: { ...observation, facts: [{ field: "camping", description }] },
    },
    { requiresFactsApproval: undefined },
    { evidence: { ...ready.evidence, field: "camping" } },
    { evidence: { ...ready.evidence, observedAt: "2026-12-21T10:00:00.000Z" } },
    ...[
      { editionYear: 2026 },
      { organizerHost: "foreign.example" },
      { sourceUrl: "https://foreign.example/arrival" },
      { facts: [] },
      { facts: [shuttle, shuttle] },
      { facts: [{ ...shuttle, description: { ...description, ru: undefined } }] },
    ].map((fields) => ({ observation: { ...observation, ...fields } })),
  ])
    assert.throws(() => inspect({ ...ready, ...change }), JSON.stringify(change));

  const point = { name: "Fixture Fortress", latitude: 50.25, longitude: 15.75 };
  const venue = (...facts) => ({
    ...ready,
    factKind: "venue",
    observation: { ...observation, facts },
    evidence: { ...ready.evidence, field: "venue", adapter: "venue-guidance-v1" },
  });
  assert.deepEqual(inspect(venue(point)), venue(point));
  for (const facts of [
    [point, point],
    [shuttle],
    [{ ...point, name: "" }],
    [{ ...point, latitude: "50.25" }],
    [{ ...point, latitude: 90 }],
    [{ ...point, longitude: -181 }],
  ])
    assert.throws(() => inspect(venue(...facts)), JSON.stringify(facts));

  const overview = (...facts) => ({
    ...venue(...facts),
    factKind: "overview",
    evidence: { ...ready.evidence, field: "overview", adapter: "overview-guidance-v1" },
  });
  assert.deepEqual(inspect(overview({ summary: description })), overview({ summary: description }));
  for (const facts of [
    [{ summary: description }, { summary: description }],
    [{ summary: { ...description, de: "" } }],
    [shuttle],
    [point],
  ])
    assert.throws(() => inspect(overview(...facts)), JSON.stringify(facts));

  const sale = (...facts) => ({
    ...venue(...facts),
    factKind: "saleStart",
    evidence: { ...ready.evidence, field: "saleStart", adapter: "saleStart-guidance-v1" },
  });
  for (const fact of [{ opensOn: "2027-03-24" }, { opensOn: "2027-03-24", opensAt: "12:00" }])
    assert.deepEqual(inspect(sale(fact)), sale(fact));
  for (const fact of [
    { opensOn: "24 March" },
    { opensOn: "2028-01-01" },
    { opensOn: "2027-03-24", opensAt: "24:00" },
    { opensAt: "12:00" },
    point,
  ])
    assert.throws(() => inspect(sale(fact)), JSON.stringify(fact));

  const tickets = (...facts) => ({
    ...venue(...facts),
    factKind: "ticketCategories",
    evidence: {
      ...ready.evidence,
      field: "ticketCategories",
      adapter: "ticketCategories-guidance-v1",
    },
  });
  const pass = {
    key: "regular",
    kind: "full_pass",
    label: "Festival pass",
    status: "unknown",
    price: { amountMinor: 19900, currency: "EUR" },
    excerpt: "Festival pass 199 EUR",
  };
  const open = { ...pass, status: "available", stockText: "199 EUR" };
  const friday = { ...pass, key: "friday", kind: "day_pass" };
  assert.deepEqual(inspect(tickets(pass, friday)), tickets(pass, friday));
  const inclusive = { ...open, price: { ...pass.price, fees: "included" } };
  for (const fact of [open, inclusive]) assert.deepEqual(inspect(tickets(fact)), tickets(fact));
  for (const facts of [
    [pass, pass],
    [{ ...pass, status: "available" }],
    [{ ...open, stockText: "on sale" }],
    [{ ...pass, stockText: "199 EUR" }],
    [{ ...pass, price: { amountMinor: 199.5, currency: "EUR" } }],
    [{ ...pass, price: { amountMinor: 19900 } }],
    [{ ...pass, price: { ...pass.price, fees: "none" } }],
    [{ ...friday, days: 1 }],
    [{ ...pass, kind: "parking" }],
    Array.from({ length: 21 }, (_, index) => ({ ...pass, key: "pass-" + index })),
  ])
    assert.throws(() => inspect(tickets(...facts)), JSON.stringify(facts));
});

test("the roster decision crosses only the existing exact candidate capability", () => {
  const rosterEvent = { ...dateEvent, profile: "candidate", decision: "rosterAdditions" };
  const ready = {
    status: "ready",
    binding: dateReady.binding,
    intent: dateReady.intent,
    interval: { startDate: proof.startDate, endDate: proof.endDate },
    additions: [
      {
        field: "headliners",
        artists: [{ id: "artist_1", name: "Reviewed Artist" }],
        evidence: {
          field: "headliners",
          adapter: "recipe-program",
          sourceUrl: proof.sourceUrl,
          observedAt: proof.observedAt,
          contentHash: proof.documentSha256,
          excerpt: "Reviewed\r\n\tArtist",
        },
      },
    ],
    requiresRosterApproval: true,
  };
  const confirmation = { ...approved, decisionSource: "candidateEvent" };
  const recorded = [];
  const launch = (_command, _options, { input }) => {
    const response = relayLineupRequest(JSON.parse(input), (_node, _arguments, opts) => {
      const request = JSON.parse(opts.input);
      recorded.push(request);
      return request.operation === "inspectProgramCandidateEvent"
        ? reply(ready)
        : reply(confirmation);
    });
    return reply(response);
  };
  assert.equal(validDispatchEvent(rosterEvent), true);
  assert.deepEqual(
    runDateReviewClient(["candidate-roster-inspect", ...dateArgs], config, launch),
    ready,
  );
  assert.deepEqual(
    runDateReviewClient(["candidate-roster-approve", ...dateArgs, proofSha256], config, launch),
    confirmation,
  );
  assert.deepEqual(recorded, [
    { operation: "inspectProgramCandidateEvent", event: rosterEvent },
    { operation: "approveProgramRosterEvent", event: rosterEvent, decisionSha256: proofSha256 },
  ]);
  assert.equal(
    validDateRequest({
      operation: "approveProgramCandidateEvent",
      event: rosterEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    }),
    false,
  );
  assert.equal(
    validDateRequest({
      operation: "holdProgramCandidateEvent",
      event: rosterEvent,
      decisionSha256: proofSha256,
    }),
    false,
  );
  assert.equal(
    validDateRequest({
      operation: "approveProgramRosterEvent",
      event: dateEvent,
      decisionSha256: proofSha256,
    }),
    false,
  );
  assert.throws(() =>
    relayLineupRequest({ operation: "inspectProgramCandidateEvent", event: rosterEvent }, () =>
      reply({ ...ready, additions: [{ ...ready.additions[0], field: "startDate" }] }),
    ),
  );
  const prompt = eventPrompt(rosterEvent, "/fixture/runbook.md");
  assert.match(prompt, /candidate-roster-inspect/);
  assert.match(prompt, /candidate-roster-approve/);
  assert.match(prompt, /creationEvidence/);
  assert.doesNotMatch(prompt, /confirm-date-correction/);
  const original = ready.additions[0];
  const inspect = () =>
    runDateReviewClient(["candidate-roster-inspect", ...dateArgs], config, launch);
  const interval = ready.interval;
  ready.interval = { startDate: null, endDate: null };
  assert.throws(inspect);
  const reviewedCredits = [
    { raw: "Existing", label: "Existing", id: "artist_0", name: "Existing" },
    { raw: "Reviewed Artiss", label: "Reviewed Artist", ...original.artists[0] },
  ];
  ready.additions = [
    {
      ...original,
      field: "lineup",
      evidence: { ...original.evidence, field: "lineup" },
      reviewedCredits,
    },
  ];
  assert.deepEqual(inspect(), ready);
  for (const change of [
    { id: "other" },
    { name: "Other" },
    { label: "Another" },
    { raw: "Injected\u001bcontrol" },
  ]) {
    ready.additions[0].reviewedCredits = [reviewedCredits[0], { ...reviewedCredits[1], ...change }];
    assert.throws(inspect);
  }
  ready.additions[0].reviewedCredits = reviewedCredits;
  ready.interval = { startDate: "2027-12-30", endDate: "2028-01-02" };
  assert.deepEqual(inspect(), ready);
  for (const [startDate, endDate] of [
    [interval.startDate, null],
    [null, interval.endDate],
    ["2027-11-30", "2028-01-02"],
    ["2027-12-30", "2028-02-01"],
    ["2027-02-29", "2027-03-01"],
    ["2027-06-02", "2027-06-01"],
    ["2028-01-01", "2028-01-02"],
  ]) {
    ready.interval = { startDate, endDate };
    assert.throws(inspect, /Invalid roster review proof/);
  }
  ready.interval = interval;
  assert.deepEqual(inspect(), ready);
  ready.additions = [original];
  ready.additions[0].evidence.excerpt = "Reviewed\u001bArtist";
  assert.throws(
    () => runDateReviewClient(["candidate-roster-inspect", ...dateArgs], config, launch),
    /Invalid roster review additions/,
  );
});

test("signed roster inspection carries ordered zero-owner proposals with both source proofs", () => {
  const event = { ...dateEvent, profile: "candidate", decision: "rosterAdditions" };
  const interval = { startDate: proof.startDate, endDate: proof.endDate };
  const entry = {
    role: "entry",
    sourceUrl: proof.sourceUrl,
    observedAt: proof.observedAt,
    contentHash: proof.documentSha256,
    verificationSha256: "e".repeat(64),
    interval,
    credits: [
      { name: "Act One", visibleIndex: 1, performerIndex: 0 },
      { name: "Act Two", visibleIndex: 0, performerIndex: 1 },
    ],
  };
  const evidence = {
    field: "lineup",
    adapter: "recipe-program",
    sourceUrl: proof.sourceUrl + "/news/",
    observedAt: proof.observedAt,
    contentHash: "f".repeat(64),
    excerpt: "Act One, Act Two",
  };
  const group = {
    field: "lineup",
    evidence,
    creationEvidence: entry,
    artists: entry.credits.map(({ name }) => ({ id: null, name, ownerCount: 0 })),
  };
  const ready = {
    status: "ready",
    binding: dateReady.binding,
    intent: dateReady.intent,
    interval,
    additions: [group],
    requiresRosterApproval: true,
  };
  const inspect = (addition) =>
    runDateReviewClient(
      ["candidate-roster-inspect", ...dateArgs],
      config,
      (_command, _args, { input }) =>
        reply(
          relayLineupRequest(JSON.parse(input), () => reply({ ...ready, additions: [addition] })),
        ),
    );
  assert.equal(validDispatchEvent(event), true);
  assert.deepEqual(inspect(group), ready);
  for (const changed of [
    { creationEvidence: undefined },
    { creationEvidence: { ...entry, credits: entry.credits.slice(0, 1) } },
    { creationEvidence: { ...entry, sourceUrl: evidence.sourceUrl } },
    { creationEvidence: { ...entry, sourceUrl: "https://other.example.test/" } },
    { creationEvidence: { ...entry, interval: { ...interval, startDate: "2027-08-19" } } },
    { artists: group.artists.toReversed() },
    { artists: [{ ...group.artists[0], ownerCount: 1 }] },
  ])
    assert.throws(() => inspect({ ...group, ...changed }));
});

test("whole-candidate review carries every changed field under the same restricted decision", async (t) => {
  const candidateEvent = { ...dateEvent, profile: "candidate", eventId: "9".repeat(64) };
  const args = [candidateEvent.eventId, ...dateArgs.slice(1)];
  assert.equal(validDispatchEvent(candidateEvent), true);
  const ready = {
    status: "ready",
    binding: dateReady.binding,
    intent: dateReady.intent,
    before: dateReady.before,
    after: { startDate: proof.startDate, endDate: proof.endDate },
    changes: [
      ...dateReady.changes,
      { field: "lineup", kind: "artist_added", after: "New Artist", reviewRequired: false },
    ],
    evidence: [
      {
        field: "startDate",
        sourceUrl: proof.sourceUrl,
        observedAt: proof.observedAt,
        contentHash: proof.documentSha256,
        adapter: "recipe-program",
        excerpt: "Festival 2027: 20–22 August",
      },
    ],
    requiresDateCorrection: true,
  };
  const approvedCandidate = { ...approved, decisionSource: "candidateEvent" };
  const inspectMany = (evidence) =>
    relayLineupRequest({ operation: "inspectProgramCandidateEvent", event: candidateEvent }, () =>
      reply({ ...ready, evidence }),
    );
  const repeated = Array.from({ length: 80 }, (_, i) => ({
    ...ready.evidence[0],
    excerpt: "Date statement " + i,
  }));
  assert.deepEqual(inspectMany(repeated).evidence, repeated);
  const inspectInterval = (startDate, endDate) => {
    const body = {
      ...ready,
      before: { startDate, endDate: "2027-12-31" },
      after: { startDate, endDate },
      changes: [
        {
          field: "endDate",
          kind: "date_changed",
          before: "2027-12-31",
          after: endDate,
          reviewRequired: true,
        },
      ],
    };
    return relayLineupRequest(
      { operation: "inspectProgramCandidateEvent", event: candidateEvent },
      () => reply(body),
    );
  };
  assert.equal(inspectInterval("2027-12-30", "2028-01-01").status, "ready");
  assert.throws(() => inspectInterval("2027-11-30", "2028-01-01"));
  assert.throws(() => inspectInterval("2027-12-30", "2028-02-01"));
  assert.throws(() => inspectInterval("2027-12-30", "2029-01-01"));
  assert.throws(() => inspectInterval("2027-12-30", "2028-01-32"));
  assert.throws(() => inspectMany([...repeated, repeated[0]]));
  assert.throws(() => inspectMany(repeated.map((item) => ({ ...item, excerpt: "é".repeat(900) }))));
  const recorded = [];
  const launch = (_command, _options, { input }) => {
    const response = relayLineupRequest(JSON.parse(input), (_node, _arguments, opts) => {
      const request = JSON.parse(opts.input);
      recorded.push(request);
      return request.operation === "inspectProgramCandidateEvent"
        ? reply(ready)
        : reply(approvedCandidate);
    });
    return reply(response);
  };
  assert.deepEqual(runDateReviewClient(["candidate-inspect", ...args], config, launch), ready);
  assert.throws(() =>
    runDateReviewClient(
      ["candidate-approve", ...args, proofSha256, "approve-date-fill"],
      config,
      launch,
    ),
  );
  assert.deepEqual(
    runDateReviewClient(
      ["candidate-approve", ...args, proofSha256, "confirm-date-correction"],
      config,
      launch,
    ),
    approvedCandidate,
  );
  assert.deepEqual(recorded, [
    { operation: "inspectProgramCandidateEvent", event: candidateEvent },
    {
      operation: "approveProgramCandidateEvent",
      event: candidateEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    },
  ]);
  assert.throws(() =>
    relayLineupRequest({ operation: "inspectDateEvent", event: candidateEvent }, () =>
      assert.fail("Candidate event reached the date-only endpoint"),
    ),
  );

  const dir = await mkdtemp(join(tmpdir(), "whole-candidate-event-test-"));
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
    dateReviewTool: true,
  };
  await writeFile(
    receiver.apiConfig,
    JSON.stringify({ baseUrl: "https://example.test", token: "fixture" }),
  );
  const sent = [];
  const dependencies = {
    fetch: async (url) => agentReply(url),
    lineupToolAvailable: async () => true,
    submit: async (params) => {
      sent.push(params);
      return { runId: "candidate-run", status: "accepted" };
    },
  };
  await assert.rejects(
    receiveEvent(candidateEvent, receiver, dependencies),
    /client temporarily unavailable/,
  );
  receiver.candidateReviewTool = true;
  await receiveEvent(candidateEvent, receiver, dependencies);
  await receiveEvent(candidateEvent, receiver, dependencies);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].message.includes("candidate-inspect " + args.join(" ")));
  assert.match(sent[0].message, /entire change set/);
});

test("complete candidate hold accepts policy-only reasons and cannot approve facts", () => {
  const event = { ...dateEvent, profile: "candidate", decision: "completeCandidateHold" };
  assert.equal(validDispatchEvent(event), true);
  assert.equal(
    validDateRequest({
      operation: "approveProgramCandidateEvent",
      event,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    }),
    false,
  );
  const ready = {
    status: "ready",
    reason: "unresolvedCandidate",
    editionYear: 2027,
    revision: 1,
    decisionSha256: proofSha256,
    planSha256: "c".repeat(64),
    changeCount: 2,
    warningCount: 0,
    warnings: [],
    reasonCount: 2,
    reviewReasons: ["Date correction", "Artist removal"],
  };
  const held = { status: "held", reason: "unresolvedCandidate", auditId: "hold_1" };
  const launch = (_command, _options, { input }) => {
    const response = relayLineupRequest(JSON.parse(input), (_node, _arguments, opts) => {
      const request = JSON.parse(opts.input);
      assert.deepEqual(request.event, event);
      return reply(request.operation === "inspectProgramCandidateEvent" ? ready : held);
    });
    return reply(response);
  };
  const inspect = ["candidate-complete-inspect", ...dateArgs];
  assert.deepEqual(runDateReviewClient(inspect, config, launch), ready);
  assert.deepEqual(
    runDateReviewClient(["candidate-complete-hold", ...dateArgs, proofSha256], config, launch),
    held,
  );
  assert.throws(() =>
    runDateReviewClient(inspect, config, () => reply({ ...ready, reasonCount: 0 })),
  );
  const prompt = eventPrompt(event, "/fixture-runbook");
  assert.match(prompt, /candidate-complete-inspect/u);
  assert.match(prompt, /candidate-complete-hold/u);
  assert.doesNotMatch(prompt, /candidate-approve|confirm-date-correction/u);
  // A misspelled name in the catalogue is work for the agent. It comes before any hold.
  const correction = prompt.indexOf("If the catalogue misspells the act, correct its name.");
  assert.ok(correction > 0 && correction < prompt.indexOf("Record the hold only"));
  assert.match(prompt, /record no hold/u);
});

test("whole-candidate warning holds use the existing protected transport without date approval", () => {
  const warningEvent = {
    ...dateEvent,
    profile: "candidate",
    decision: "warningHold",
    eventId: "7".repeat(64),
  };
  const args = [warningEvent.eventId, ...dateArgs.slice(1)];
  assert.equal(validDispatchEvent(warningEvent), true);
  assert.equal(validDispatchEvent({ ...warningEvent, profile: "dates" }), false);
  assert.equal(validDispatchEvent({ ...warningEvent, decision: "approve" }), false);
  assert.equal(
    validDateRequest({
      operation: "approveProgramCandidateEvent",
      event: warningEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    }),
    false,
  );
  const ready = {
    status: "ready",
    reason: "noFacts",
    decisionSha256: proofSha256,
    editionYear: 2027,
    revision: 1,
    warningCount: 1,
    warnings: ["No affirmative source evidence"],
  };
  const held = { status: "held", reason: "noFacts", auditId: "hold_1" };
  const recorded = [];
  const launch = (_command, _options, { input }) => {
    const response = relayLineupRequest(JSON.parse(input), (_node, _arguments, opts) => {
      const request = JSON.parse(opts.input);
      recorded.push(request);
      const result = request.operation === "inspectProgramCandidateEvent" ? ready : held;
      return reply(
        request.event.decision === "admissionWarningHold"
          ? { ...result, reason: "ordinaryAdmissionUnproven" }
          : result,
      );
    });
    return reply(response);
  };
  assert.deepEqual(
    runDateReviewClient(["candidate-warning-inspect", ...args], config, launch),
    ready,
  );
  assert.deepEqual(
    runDateReviewClient(["candidate-warning-hold", ...args, proofSha256], config, launch),
    held,
  );
  assert.deepEqual(recorded, [
    { operation: "inspectProgramCandidateEvent", event: warningEvent },
    { operation: "holdProgramCandidateEvent", event: warningEvent, decisionSha256: proofSha256 },
  ]);
  const prompt = eventPrompt(warningEvent, "/fixture-runbook");
  assert.match(prompt, /candidate-warning-inspect/u);
  assert.match(prompt, /candidate-warning-hold/u);
  assert.doesNotMatch(prompt, /candidate-approve|confirm-date-correction/u);
  const admissionEvent = { ...warningEvent, decision: "admissionWarningHold" };
  assert.equal(validDispatchEvent(admissionEvent), true);
  assert.equal(
    validDateRequest({
      operation: "approveProgramCandidateEvent",
      event: admissionEvent,
      decisionSha256: proofSha256,
      confirmDateCorrection: true,
    }),
    false,
  );
  assert.deepEqual(
    runDateReviewClient(["candidate-admission-warning-inspect", ...args], config, launch),
    {
      ...ready,
      reason: "ordinaryAdmissionUnproven",
    },
  );
  assert.deepEqual(
    runDateReviewClient(["candidate-admission-warning-hold", ...args, proofSha256], config, launch),
    { ...held, reason: "ordinaryAdmissionUnproven" },
  );
  assert.deepEqual(recorded.slice(2), [
    { operation: "inspectProgramCandidateEvent", event: admissionEvent },
    { operation: "holdProgramCandidateEvent", event: admissionEvent, decisionSha256: proofSha256 },
  ]);
  const admissionPrompt = eventPrompt(admissionEvent, "/fixture-runbook");
  assert.match(admissionPrompt, /candidate-admission-warning-hold/u);
  assert.doesNotMatch(admissionPrompt, /candidate-approve|confirm-date-correction/u);
});

test("page roster transport carries source billing, sealed witnesses and the signed effects", () => {
  const event = { ...dateEvent, profile: "candidate", decision: "pageRosterAdditions" };
  const dateWitness = {
    adapter: "recipe-program",
    sourceUrl: proof.sourceUrl,
    observedAt: proof.observedAt,
    contentHash: proof.documentSha256,
  };
  const evidence = { ...dateWitness, field: "lineup", excerpt: "KNOWN ARTIST, New Artist" };
  const ready = {
    status: "ready",
    binding: dateReady.binding,
    intent: dateReady.intent,
    interval: { startDate: proof.startDate, endDate: proof.endDate },
    additions: [
      {
        field: "lineup",
        evidence,
        artists: [
          { id: "artist_1", name: "Known Artist", billingText: "KNOWN ARTIST" },
          { id: null, ownerCount: 0, name: "New Artist", billingText: "New Artist" },
        ],
      },
    ],
    pageEvidence: [
      { ...dateWitness, field: "startDate", excerpt: proof.startDate },
      { ...dateWitness, field: "endDate", excerpt: proof.endDate },
      evidence,
    ],
    effects: ["appendRoster", "createUnresolvedArtists"],
    requiresRosterApproval: true,
  };
  const confirmation = { ...approved, decisionSource: "candidateEvent" };
  const recorded = [];
  const launch =
    (inspection) =>
    (_command, _options, { input }) =>
      reply(
        relayLineupRequest(JSON.parse(input), (_node, _arguments, opts) => {
          const request = JSON.parse(opts.input);
          recorded.push(request);
          return reply(
            request.operation === "inspectProgramCandidateEvent" ? inspection : confirmation,
          );
        }),
      );
  const inspect = (inspection) =>
    runDateReviewClient(["candidate-page-roster-inspect", ...dateArgs], config, launch(inspection));
  assert.deepEqual(inspect(ready), ready);
  assert.deepEqual(
    runDateReviewClient(
      ["candidate-page-roster-approve", ...dateArgs, proofSha256],
      config,
      launch(ready),
    ),
    confirmation,
  );
  const approval = { operation: "approveProgramRosterEvent", event, decisionSha256: proofSha256 };
  assert.deepEqual(recorded, [{ operation: "inspectProgramCandidateEvent", event }, approval]);
  assert(!validDateRequest({ ...approval, effects: ready.effects }));
  assert(!validDateRequest({ ...approval, operation: "requeuePageSequenceRoster" }));
  assert(!validDateRequest({ ...approval, operation: "approveProgramCandidateEvent" }));
  const firstLineup = (count) => {
    const artists = Array.from({ length: count }, (_, index) => {
      const name = `Synthetic Act ${index}`;
      return { id: `artist_${index}`, name, billingText: name };
    });
    return {
      ...ready,
      additions: [{ ...ready.additions[0], artists }],
      effects: ["appendRoster"],
    };
  };
  assert.deepEqual(inspect(firstLineup(500)), firstLineup(500));
  for (const change of [
    firstLineup(501),
    { effects: ["appendRoster"] },
    { effects: [...ready.effects, "provider"] },
    { pageEvidence: ready.pageEvidence.slice(0, 2) },
    { pageEvidence: ready.pageEvidence.slice(1) },
    {
      additions: [
        { ...ready.additions[0], artists: [{ ...ready.additions[0].artists[1], ownerCount: 1 }] },
      ],
    },
  ])
    assert.throws(() => inspect({ ...ready, ...change }));
  const prompt = eventPrompt(event, "/fixture/runbook.md");
  assert.match(prompt, /candidate-page-roster-inspect/);
  assert.match(prompt, /candidate-page-roster-approve/);
  assert.match(prompt, /proposed effects before signing the digest/);
  assert.doesNotMatch(prompt, /candidate-complete-hold/);
});

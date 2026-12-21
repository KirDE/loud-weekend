import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { extractFestivalCandidate } from "../lib/ingestion/extract.ts";
import { validDispatchEvent } from "../lib/ingestion/import-event-transport.mjs";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { validateRecipeDraft } from "../lib/ingestion/recipes/drafts.ts";
import {
  diagnoseRecipeReplay,
  readProgramEntryWitness,
  recipeCollectionOutcome,
} from "../lib/ingestion/recipes/replay.ts";
import {
  prepareRecipeCaptureSet,
  recipePairSha256,
  replaySealedRecipe,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import { eventPrompt, receiveEvent } from "../scripts/import-event-receiver.mjs";
import {
  archiveFixtureBinding,
  archiveFixtureBodies,
  archiveFixtureRecipe,
  boundedArchiveFixtureRecipe,
  padArchiveFixtureMarker,
} from "./support/recipe-archive-watch.ts";

const origin = "https://full-force.de";
const binding = archiveFixtureBinding(origin);
const url = origin + "/";
const at = "2026-12-09T15:00:00.000Z";
const expiry = "2026-12-10T15:00:00.000Z";
const [german, english] = await Promise.all(
  ["home", "english"].map((name) => readFile(archiveFixtureBodies(name), "utf8")),
);
const capture = (body) => ({ url, format: "html", observedAt: at, body });
const acquisition = [
  { requestedUrl: url, finalUrl: url, redirects: [], status: 200, contentType: "text/html" },
];
const source = {
  festivalSlug: "full-force",
  url,
  editionYear: 2027,
  strategies: ["manual_review"],
  enabled: true,
};

test("the retained archive locales and coherent recent rollover prove only the older year", () => {
  for (const [body, observedYear, recoveredEventBrace] of [
    [german, 2024, false],
    [english, 2024, true],
    [german.replaceAll("2024", "2026"), 2026, false],
  ]) {
    assert.deepEqual(extractFestivalCandidate(body, source, at).warnings, []);
    const sealed = prepareRecipeCaptureSet(
      binding,
      archiveFixtureRecipe,
      [capture(body)],
      expiry,
      acquisition,
    );
    assert.equal(sealed.manifest.version, 2);
    assert.deepEqual(sealed.manifest.archiveWatch, {
      outcome: "archive",
      observedYear,
      recoveredEventBrace,
    });
    const replay = replaySealedRecipe(
      binding,
      archiveFixtureRecipe,
      sealed.sha256,
      sealed.manifest,
      sealed.captures,
      at,
    );
    assert.equal(replay.status, "replayed");
    assert.deepEqual(replay.preview.archiveWatch, sealed.manifest.archiveWatch);
    assert.deepEqual(replay.preview.observations, {});
    assert.equal(recipeCollectionOutcome(replay.preview.steps), "success");
  }
});

test("archive comparison uses the program entry budget and preserves the exact declarative pair", () => {
  const read = (body, programBinding, recipe = boundedArchiveFixtureRecipe) =>
    readProgramEntryWitness(binding, recipe, [capture(body)], { kind: "archive", programBinding });
  const sealed = prepareRecipeCaptureSet(
    binding,
    boundedArchiveFixtureRecipe,
    [capture(german)],
    expiry,
    acquisition,
  );
  const padded = (bytes) => german + " ".repeat(bytes - Buffer.byteLength(german));
  const ordinary = padded(1048576);
  const large = padded(2097152);
  assert.deepEqual(
    read(ordinary, binding, archiveFixtureRecipe).archiveWatch,
    sealed.manifest.archiveWatch,
  );
  assert.throws(() => read(ordinary + " ", binding), /Invalid captured/);
  for (const entryMaxBytes of [1048576, 2097152]) {
    const program = { ...binding, entryMaxBytes };
    const prior = read(large, program);
    assert.deepEqual(prior.archiveWatch, sealed.manifest.archiveWatch);
    assert.equal(recipePairSha256(prior.pair), sealed.manifest.pairSha256);
    assert.deepEqual(read(ordinary + " 2027", program).archiveWatch, {
      outcome: "review",
      reason: "currentOrFutureMarker",
    });
    assert.throws(() => read(large + " ", program), /Invalid captured/);
    assert.throws(() => read(large, { ...program, entryFetchPath: "/en" }), /Invalid program/);
    assert.throws(() => read(large, { ...program, editionYear: 2028 }), /Invalid program/);
  }
  assert.throws(
    () =>
      prepareRecipeCaptureSet(
        binding,
        boundedArchiveFixtureRecipe,
        [capture(ordinary + " ")],
        expiry,
        acquisition,
      ),
    /Invalid captured/,
  );
});

test("the archive entry and its embedded JSON opt in independently of other capture bounds", () => {
  const recipe = boundedArchiveFixtureRecipe;
  const body = padArchiveFixtureMarker(german, 570 * 1024);
  const captures = [capture(body)];
  assert.throws(
    () => diagnoseRecipeReplay(binding, archiveFixtureRecipe, captures),
    /Invalid captured document/,
  );
  const entryOnly = structuredClone(recipe);
  delete entryOnly.steps[0].archiveWatch.embeddedMaxBytes;
  assert.deepEqual(diagnoseRecipeReplay(binding, entryOnly, captures).archiveWatch, {
    outcome: "review",
    reason: "embeddedEditionUnproven",
  });
  const markerOnly = structuredClone(recipe);
  delete markerOnly.steps[0].access.maxBytes;
  assert.throws(() => validateRecipeDraft(binding, markerOnly), /requires a matching entry bound/);
  const unrelated = structuredClone(recipe);
  delete unrelated.steps[0].archiveWatch;
  unrelated.steps[0].fields.organizerName = { kind: "html", selector: "p" };
  assert.throws(
    () => validateRecipeDraft(binding, unrelated),
    /extended entry requires an archive observation/,
  );

  assert.throws(
    () => prepareRecipeCaptureSet(binding, recipe, captures, expiry),
    /Missing capture acquisition/,
  );
  const inappropriateType = acquisition.map((receipt) => ({
    ...receipt,
    contentType: "application/json",
  }));
  assert.throws(
    () => prepareRecipeCaptureSet(binding, recipe, captures, expiry, inappropriateType),
    /capture transport proof is invalid/,
  );
  const sealed = prepareRecipeCaptureSet(binding, recipe, captures, expiry, acquisition);
  const [document] = sealed.manifest.documents;
  assert.equal(document.maxBytes, 1024 * 1024);
  assert.equal(document.sha256, sha256Text(body));
  assert.equal(document.bytes, Buffer.byteLength(body));
  assert.deepEqual(sealed.manifest.archiveWatch, {
    outcome: "archive",
    observedYear: 2024,
    recoveredEventBrace: false,
  });
  assert.deepEqual(sealed.captures, captures);
  assert.equal(
    replaySealedRecipe(binding, recipe, sealed.sha256, sealed.manifest, captures, at).status,
    "replayed",
  );
  const alteredCap = structuredClone(sealed.manifest);
  delete alteredCap.documents[0].maxBytes;
  assert.equal(
    replaySealedRecipe(
      binding,
      recipe,
      sha256Text(JSON.stringify(alteredCap)),
      alteredCap,
      captures,
      at,
    ).status,
    "invalid",
  );

  const oversizedMarker = padArchiveFixtureMarker(german, 768 * 1024);
  assert.deepEqual(diagnoseRecipeReplay(binding, recipe, [capture(oversizedMarker)]).archiveWatch, {
    outcome: "review",
    reason: "embeddedEditionUnproven",
  });
  const oversizedStructured = body.replace(
    /("startDate":\s*")/,
    '"fixturePadding":"' + "x".repeat(64 * 1024) + '",$1',
  );
  assert.notEqual(oversizedStructured, body);
  assert.deepEqual(
    diagnoseRecipeReplay(binding, recipe, [capture(oversizedStructured)]).archiveWatch,
    {
      outcome: "review",
      reason: "structuredEditionUnproven",
    },
  );
  const lateClaim = body.replace("</body>", "<p>20&#x32;7</p></body>");
  assert.deepEqual(diagnoseRecipeReplay(binding, recipe, [capture(lateClaim)]).archiveWatch, {
    outcome: "review",
    reason: "currentOrFutureMarker",
  });
  assert.throws(
    () => diagnoseRecipeReplay(binding, recipe, [capture(body + "x".repeat(512 * 1024))]),
    /Invalid captured document/,
  );
});

test("new, changed, foreign or broken homepage markers keep healthy manual review", () => {
  for (const body of [
    german.replaceAll("2024", "2027"),
    german.replaceAll("2024", "2028"),
    german.replace("21. - 23. Juni 2024", "21. - 23. Juni 2025"),
    german.replace('id="__NEXT_DATA__"', 'id="unknown"'),
    german.replace('"published": true', '"published": false'),
    german.replace('"name": "FULL FORCE Festival"', '"name": "Foreign Festival"'),
    german.replace("Ferropolis, Germany", "Another site"),
    german.replace('"startDate": "2024', '"startDate": "2025'),
    german.replace(
      '"route_identifier": "fullforce2024"',
      '"route_identifier": "fullforce2024", "next": "2028"',
    ),
    german.replace("</body>", "<p>21. - 23. Juni 2024</p><p>Ferropolis, Germany</p></body>"),
    english.replace('"name": "FULL FORCE Festival",', '"name":'),
    "<main>Current page has a new layout</main>",
  ]) {
    assert.match(extractFestivalCandidate(body, source, at).warnings[0], /Manual review only/);
    const replay = diagnoseRecipeReplay(binding, archiveFixtureRecipe, [capture(body)]);
    assert.equal(replay.archiveWatch.outcome, "review");
    assert.equal(recipeCollectionOutcome(replay.steps), "success");
    assert.deepEqual(replay.observations, {});
  }
  const hidden = german.replace("<p>21.", "<p hidden>21.");
  assert.notEqual(hidden, german);
  assert.deepEqual(extractFestivalCandidate(hidden, source, at).warnings, []);
  assert.deepEqual(
    diagnoseRecipeReplay(binding, archiveFixtureRecipe, [capture(hidden)]).archiveWatch,
    {
      outcome: "review",
      reason: "heroUnproven",
    },
  );
});

test("exact direct authorization and event-brace recovery are immutable and opt in", () => {
  assert.equal(validateRecipeDraft(binding, archiveFixtureRecipe).revision, 1);
  assert.throws(() =>
    diagnoseRecipeReplay(binding, archiveFixtureRecipe, [
      { ...capture(german), url: origin + "/elsewhere" },
    ]),
  );
  assert.throws(() =>
    validateRecipeDraft({ ...binding, documentPaths: ["/", "/en/"] }, archiveFixtureRecipe),
  );
  const noRepair = structuredClone(archiveFixtureRecipe);
  delete noRepair.steps[0].archiveWatch.recoverMissingEventBrace;
  const replay = diagnoseRecipeReplay(binding, noRepair, [capture(english)]);
  assert.deepEqual(replay.archiveWatch, { outcome: "review", reason: "structuredEditionUnproven" });
  const tampered = structuredClone(archiveFixtureRecipe);
  tampered.steps[0].fields.organizerName = { kind: "html", selector: "p" };
  assert.throws(() => validateRecipeDraft(binding, tampered));
  const duplicateField = structuredClone(archiveFixtureRecipe);
  const fields = duplicateField.steps[0].archiveWatch.embeddedFields;
  fields.endDate = fields.startDate;
  assert.throws(() => validateRecipeDraft(binding, duplicateField), /distinct/i);
});

test("decoded current-year claims and inert marker scripts require manual review", () => {
  for (const claim of [
    "<h2>Full Force &#50;027 first artists</h2>",
    "<h2>Full Force 20&#x32;7 first artists</h2>",
    "<h2>Full Force 20<strong>27</strong> first artists</h2>",
    '<a href="/news/20&#50;8/">Advance news</a>',
  ]) {
    const body = german.replace("</body>", claim + "</body>");
    assert.deepEqual(extractFestivalCandidate(body, source, at).warnings, []);
    assert.deepEqual(
      diagnoseRecipeReplay(binding, archiveFixtureRecipe, [capture(body)]).archiveWatch,
      {
        outcome: "review",
        reason: "currentOrFutureMarker",
      },
    );
  }
  for (const [script, reason] of [
    [/<script\b[^>]*id="__NEXT_DATA__"[^>]*>[\s\S]*?<\/script>/, "embeddedEditionUnproven"],
    [
      /<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/,
      "structuredEditionUnproven",
    ],
  ]) {
    for (const [open, close] of [
      ["<template>", "</template>"],
      ["<div inert>", "</div>"],
      ["<noscript>", "</noscript>"],
    ]) {
      const body = german.replace(script, (marker) => open + marker + close);
      assert.notEqual(body, german);
      assert.deepEqual(
        diagnoseRecipeReplay(binding, archiveFixtureRecipe, [capture(body)]).archiveWatch,
        {
          outcome: "review",
          reason,
        },
      );
    }
  }
});

test("the retained archive proof is derived again and review delivery is a manual handoff only", () => {
  const sealed = prepareRecipeCaptureSet(
    binding,
    archiveFixtureRecipe,
    [capture(german)],
    expiry,
    acquisition,
  );
  const manifest = {
    ...sealed.manifest,
    archiveWatch: { outcome: "review", reason: "heroUnproven" },
  };
  assert.deepEqual(
    replaySealedRecipe(
      binding,
      archiveFixtureRecipe,
      sha256Text(JSON.stringify(manifest)),
      manifest,
      sealed.captures,
      at,
    ),
    { status: "invalid" },
  );

  const event = {
    kind: "recipe",
    profile: "archive",
    notice: "review",
    candidateId: "candidate",
    sourceId: "source",
    attemptId: randomUUID(),
    eventId: "4".repeat(64),
  };
  assert(validDispatchEvent(event));
  assert(!validDispatchEvent({ ...event, notice: "fetch_error" }));
  assert(!validDispatchEvent({ ...event, added: "unbounded" }));
  const prompt = eventPrompt(event, "unused", true, true, true);
  assert.match(prompt, /authorized administrator doing protected recipe review/);
  assert.match(prompt, /Make no tool calls or decisions/);
  assert.match(prompt, /"sourceId":"source"/);
  assert.match(prompt, new RegExp(event.eventId));
  assert.doesNotMatch(prompt, /candidateId|attemptId/);
  assert.equal(
    prompt,
    eventPrompt({ ...event, candidateId: "fresh-candidate", attemptId: randomUUID() }, "unused"),
  );
});

async function archiveReceiverFixture(t) {
  const scratch = await mkdtemp(path.join(tmpdir(), "archive-receiver-test-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const apiConfig = path.join(scratch, "api-config.json");
  await writeFile(
    apiConfig,
    JSON.stringify({ baseUrl: "https://example.test/", token: "fixture" }),
  );
  return {
    stateDir: path.join(scratch, "event-receipts"),
    apiConfig,
    agentId: "fixture",
    sessionKey: "fixture-session",
    to: "fixture-destination",
    threadId: "fixture-topic",
    accountId: "fixture-account",
  };
}

test("the scoped archive receiver ignores obsolete work and hands off a live event once", async (t) => {
  const config = await archiveReceiverFixture(t);
  const event = {
    kind: "recipe",
    profile: "archive",
    notice: "review",
    candidateId: "candidate",
    sourceId: "source",
    attemptId: randomUUID(),
    eventId: "4".repeat(64),
  };
  let live = false;
  let submitted = 0;
  const deps = {
    fetch: async (target) => {
      assert.equal(target.pathname, "/api/ingestion/agent/");
      assert.equal(target.searchParams.get("mode"), "event");
      assert.deepEqual(JSON.parse(target.searchParams.get("event")), event);
      return Response.json(live ? { ready: true } : { ready: false, obsolete: true });
    },
    submit: async (message) => {
      assert.equal(message.threadId, config.threadId);
      assert.equal(message.idempotencyKey, "festival-import-" + event.eventId);
      assert.match(message.message, /Make no tool calls or decisions/);
      submitted++;
      return { status: "accepted", runId: "archive-test" };
    },
  };
  assert.deepEqual(await receiveEvent(event, config, deps), {
    eventId: event.eventId,
    status: "obsolete",
  });
  assert.equal(submitted, 0);
  live = true;
  const accepted = { eventId: event.eventId, status: "accepted" };
  assert.deepEqual(await receiveEvent(event, config, deps), accepted);
  assert.deepEqual(await receiveEvent(event, config, deps), accepted);
  assert.equal(submitted, 1);
});

test("parallel archive receiver calls persist valid receipts under the same Gateway key", async (t) => {
  const config = await archiveReceiverFixture(t);
  const common = { kind: "recipe", profile: "archive", notice: "review", sourceId: "source" };
  const eventId = "6".repeat(64);
  const events = Array.from({ length: 6 }, (_, index) => ({
    ...common,
    eventId,
    candidateId: `candidate-${index}`,
    attemptId: randomUUID(),
  }));
  const expected = new Map(events.map((event) => [event.attemptId, event]));
  const gate = Promise.withResolvers();
  const submissions = [];
  const deps = {
    fetch: async (target) => {
      const event = JSON.parse(target.searchParams.get("event"));
      assert.deepEqual(event, expected.get(event.attemptId));
      return Response.json({ ready: true });
    },
    submit: async (params) => {
      submissions.push(params);
      if (submissions.length === events.length) gate.resolve();
      await gate.promise;
      return { status: "accepted", runId: "same-episode-run" };
    },
  };
  const accepted = { eventId, status: "accepted" };
  assert.deepEqual(
    await Promise.all(events.map((event) => receiveEvent(event, config, deps))),
    events.map(() => accepted),
  );
  assert.equal(submissions.length, events.length);
  assert(submissions.every((params) => params.idempotencyKey === `festival-import-${eventId}`));
  assert(submissions.every((params) => params.message === submissions[0].message));
  const receipt = path.join(config.stateDir, eventId + ".json");
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).status, "accepted");
  if (process.platform !== "win32") assert.equal((await stat(receipt)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(config.stateDir), [eventId + ".json"]);
  assert.deepEqual(await receiveEvent(events[0], config, deps), accepted);
  assert.equal(submissions.length, events.length);
});

test("archive receiver removes its sibling temporary file if receipt rename fails", async (t) => {
  const config = await archiveReceiverFixture(t);
  const event = {
    kind: "recipe",
    profile: "archive",
    notice: "review",
    sourceId: "source",
    eventId: "8".repeat(64),
    candidateId: "candidate",
    attemptId: randomUUID(),
  };
  const obstruction = event.eventId + ".json";
  await assert.rejects(
    receiveEvent(event, config, {
      fetch: async () => Response.json({ ready: true }),
      submit: async () => {
        await mkdir(path.join(config.stateDir, obstruction), { mode: 0o700 });
        return { status: "accepted", runId: "same-episode-run" };
      },
    }),
  );
  assert.deepEqual(await readdir(config.stateDir), [obstruction]);
});

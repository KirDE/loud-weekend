import "./support/in-process-recipe-sandbox.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  RECIPE_PROGRAM_ENGINE,
  SEQUENCE_PAGE_BYTES,
} from "../lib/ingestion/recipe-program/protocol.ts";
import { createProgramAcquirer } from "../lib/ingestion/recipes/acquisition.ts";
import { sha256Text } from "../lib/ingestion/recipes/capture.ts";
import { createLocalRecipeOriginBudget } from "../lib/ingestion/recipes/origin-budget.ts";
import {
  CaptureQuotaError,
  decodeRecipeCapturePayload,
  sequenceSlotBytes,
  programBodyCount,
  readApprovedProgramControl,
  storeApprovedProgramControl,
  storeWorkerRecipeCaptures,
} from "../lib/ingestion/recipes/capture-store.ts";
import { proveProgramHtmlChainCaptures } from "../lib/ingestion/recipes/program-captures.ts";
import { storedRows } from "./support/stored-rows.mjs";
import {
  prepareProgramCaptureSet,
  captureStorageManifest,
  programAcquisitionMatches,
  readSealedRecipeManifest,
  verifyRetainedProgramCaptures,
  verifySealedProgramCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";

const now = "2026-04-04T10:00:00.000Z";
const expiry = "2026-04-05T10:00:00.000Z";
const origin = "https://festival.example.test";
const binding = {
  version: 1,
  bindingId: "pages",
  revision: 1,
  editionYear: 2027,
  origin,
  entryPath: "/",
  documentPaths: ["/"],
  pageSequence: {
    maxPages: 9,
    routes: [
      { path: "/list/", format: "html" },
      { path: "/data/", format: "json" },
      { prefix: "/posts/", selector: "a" },
    ],
    discovery: `function parse({ documents }) {
      if (documents.length === 1) return { next: [{path:"/list/",parent:0},{path:"/data/",parent:0}] };
      return { next: documents.length === 3 ? ["one","two","three"].map(id => ({
        path:"/posts/"+id+"/",parent:1
      })) : [] };
    }`,
  },
};
const recipe = {
  version: 2,
  recipeId: "pages",
  revision: 1,
  engine: RECIPE_PROGRAM_ENGINE,
  source: "function parse() { return {candidate:{}} }",
  verification: "function parse({documents}) { return {count: documents.length} }",
};
const draft = { binding, recipe, revision: 1, programSha256: sha256Text(recipe.source) };
const scope = { sourceId: "source", actorId: "admin", draft };
const result = { status: "parsed", value: { candidate: {} } };
const verification = { status: "parsed", value: { count: 6 } };
const payload = JSON.stringify({ result, verification });
const program = { payload, outcome: { status: "candidate", diagnostic: false } };
const links = ["one", "two", "three"].map((id) => `<a href="/posts/${id}/">${id}</a>`).join("");
const paths = ["/", "/list/", "/data/", "/posts/one/", "/posts/two/", "/posts/three/"];
function pages(bodies = ["entry", links, "{}", "one", "two", "three"]) {
  return paths.map((path, i) => ({
    url: origin + path,
    format: i === 2 ? "json" : "html",
    body: bodies[i],
    observedAt: now,
  }));
}
const receipts = pages().map(({ url, format }) => ({
  requestedUrl: url,
  finalUrl: url,
  redirects: [],
  status: 200,
  contentType: format === "html" ? "text/html" : "application/json",
}));
function store(charged = 0, sourceCharged = 0, stored = {}) {
  const usage = { charged, sourceCharged };
  const saved = { bodies: [] };
  const captures = {
    rows: () => (saved.run ? [saved.run] : []),
    create: async (run) => (saved.run = { ...run, id: "capture", draft, pin: null }),
  };
  const bodies = {
    rows: () => saved.bodies.toReversed(),
    createAll: async (rows) => (saved.bodies = rows),
  };
  const models = {
    ...stored,
    ImporterRecipeCaptureRun: captures,
    ImporterRecipeCaptureBody: bodies,
  };
  return { db: storedRows(models, () => [{ now: new Date(), ...usage }]), saved, usage };
}
test("page sequences preserve the approved physical entry across compact storage and replay", async () => {
  const pair = { ...binding, entryFetchPath: "/en/" };
  const physical = origin + pair.entryFetchPath;
  const urls = [];
  const clock = () => Date.parse(now);
  const collect = createProgramAcquirer(
    async (url) => {
      const i = urls.push(url) - 1;
      return new Response(pages()[i].body, {
        headers: { "content-type": receipts[i].contentType },
      });
    },
    createLocalRecipeOriginBudget(clock),
    clock,
  );
  const { captures, acquisition } = await collect(pair);
  assert.deepEqual(urls, [physical, ...paths.slice(1).map((path) => origin + path)]);
  assert.deepEqual(captures, pages());
  const proof = await proveProgramHtmlChainCaptures(pair, captures);
  const prepare = (rows) =>
    prepareProgramCaptureSet(pair, recipe, captures, expiry, rows, undefined, proof);
  const sealed = prepare(acquisition);
  const stored = JSON.parse(JSON.stringify(captureStorageManifest(sealed.manifest)));
  assert.equal(
    readSealedRecipeManifest(stored, sealed.sha256).documents[0].acquisition.finalUrl,
    physical,
  );
  const replay = () =>
    verifySealedProgramCaptures(
      pair,
      recipe,
      sealed.sha256,
      stored,
      captures,
      now,
      undefined,
      proof,
    );
  assert.equal(replay().status, "verified");
  stored.documents[0].pop();
  assert.equal(replay().status, "invalid");
  assert.equal(
    programAcquisitionMatches(binding, sealed.manifest.documents, undefined, true),
    false,
  );
  assert.throws(() => prepare(receipts));
  for (const url of [origin + "/other/", "https://other.example/en/", origin + "/list/"]) {
    assert.throws(() =>
      prepare([{ ...acquisition[0], requestedUrl: url, finalUrl: url }, ...acquisition.slice(1)]),
    );
  }
  await assert.rejects(collect({ ...pair, entryFetchPath: "/list/" }));
});

test("the sealed byte total pins the historical widths and the three-slot maximum", () => {
  const MiB = 1024 * 1024;
  for (const [bytes, width, count] of [
    [1.5 * MiB, MiB / 2, 3],
    [1.5 * MiB + 1, MiB, 2],
    [3 * MiB, MiB, 3],
    [3 * MiB + 1, 17_476_267, 1],
    [50 * MiB, 17_476_267, 3],
  ]) {
    assert.equal(sequenceSlotBytes(bytes), width);
    assert.equal(programBodyCount({ pageSequence: true, documents: [{ bytes }] }), count + 1);
  }
});

test("V3 sequence receipts charge exactly 50 MiB, reject an extra byte and retain page limits", () => {
  const documents = receipts.map((acquisition, index) => ({
    url: acquisition.requestedUrl,
    format: index === 2 ? "json" : "html",
    observedAt: now,
    bytes: index === 5 ? 1 : SEQUENCE_PAGE_BYTES - Number(index === 4),
    sha256: "a".repeat(64),
    acquisition,
  }));
  const read = () => {
    const m = {
      version: 3,
      engine: RECIPE_PROGRAM_ENGINE,
      pairSha256: "a".repeat(64),
      expiresAt: expiry,
      documents,
      programSha256: draft.programSha256,
      pageSequence: true,
    };
    return readSealedRecipeManifest(m, sha256Text(JSON.stringify(m)));
  };
  assert(read());
  documents[5].bytes++;
  assert.equal(read(), null);
  documents[4].bytes -= 2;
  documents[0].bytes++;
  assert.equal(read(), null);
});

for (const size of [512 * 1024, 1024 * 1024]) {
  test(`page controls preserve UTF-8 across three unordered ${size}-byte slots`, async () => {
    const captures = pages([
      "x".repeat(size - 1),
      "🎼" + links,
      "{}",
      "y".repeat(size - 6 - links.length),
      "🎼",
      "\uFEFFthree",
    ]);
    const proof = await proveProgramHtmlChainCaptures(binding, captures);
    const { db, saved } = store();
    const run = await storeApprovedProgramControl(db, scope, captures, receipts, now, proof);
    const rows = saved.bodies;
    assert.deepEqual(
      rows.map((row) => row.position),
      [0, 1, 2],
    );
    assert.deepEqual(
      rows.map((row) => row.body.length),
      [size, size, 11],
    );
    assert.deepEqual(
      Buffer.concat(rows.map((row) => row.body)),
      Buffer.from(captures.map((c) => c.body).join("")),
    );
    const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
    assert.equal(manifest.pageSequence, true);
    // A single, larger slot must never substitute for the exact legacy boundaries.
    assert.equal(
      decodeRecipeCapturePayload(manifest, [
        { position: 0, body: Buffer.concat([rows[0].body, rows[1].body]) },
        { position: 1, body: rows[2].body },
      ]),
      null,
    );
    assert.deepEqual(
      manifest.documents.map((d) => d.acquisition),
      receipts,
    );
    assert.deepEqual(
      manifest.documents.map((d) => d.sha256),
      captures.map((c) => sha256Text(c.body)),
    );
    const key = {
      ...scope,
      id: run.id,
      manifestSha256: run.manifestSha256,
      expiresAt: run.expiresAt.toISOString(),
    };
    const restored = await readApprovedProgramControl(db, key, now);
    assert.deepEqual(restored.captures, captures);
    assert.ok(restored.chainProof);
    assert.equal(await readApprovedProgramControl(db, key, key.expiresAt), null);
    const [a, b, c] = rows;
    for (const broken of [
      [a, c],
      [a, a, c],
      [a, b, c, c],
      [a, b, { ...c, position: 3 }],
      [a, b, { ...c, body: c.body.subarray(1) }],
      [a, b, { ...c, body: Buffer.concat([c.body, Buffer.from("x")]) }],
      [{ ...a, body: b.body }, { ...b, body: a.body }, c],
      [
        { ...a, body: a.body.subarray(0, -1) },
        { ...b, body: Buffer.concat([a.body.subarray(-1), b.body]) },
        c,
      ],
    ])
      assert.equal(decodeRecipeCapturePayload(manifest, broken), null);
  });
}

test("page workers reserve position three for the checked result even with one populated chunk", async () => {
  const observedAt = new Date(Date.now() - 1000).toISOString();
  const captures = pages().map((c) => ({ ...c, observedAt }));
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const editionId = "edition";
  const source = {
    editionId,
    editionYear: binding.editionYear,
    festivalId: "festival",
    url: origin + "/",
    edition: { year: binding.editionYear, festivalId: "festival", recordState: "CURRENT" },
    requestHeaders: null,
    fetchUrl: null,
    followLinkPattern: null,
    leaseExpiresAt: new Date(Date.now() + 60_000),
  };
  const claimedAt = new Date(observedAt);
  const { db, saved, usage } = store(0, 0, {
    ImporterRecipeDraft: [{ ...draft, editionId }],
    FestivalSource: [source],
    FestivalEdition: [{ id: editionId }],
    ImporterRecipeActivation: [{ sourceId: scope.sourceId }],
    RecipeAttemptPin: [{ claimedAt, generation: 1, catalogueContext: null }],
  });
  const save = () =>
    storeWorkerRecipeCaptures(
      db,
      { sourceId: scope.sourceId, revision: 1 },
      captures,
      { owner: "worker", id: "pin", updatedAt: claimedAt },
      receipts,
      { result, verification, outcome: program.outcome },
      proof,
    );
  const available = 160 * 1024 * 1024 - (captures.length + 1) * 32 * 1024;
  const charge = (bytes) => Object.assign(usage, { charged: bytes, sourceCharged: bytes });
  charge(available + 1);
  await assert.rejects(
    save(),
    (error) => error instanceof CaptureQuotaError && error.quota === "source",
  );
  assert.equal(saved.run, undefined);
  charge(available);
  const run = await save();
  const manifest = readSealedRecipeManifest(run.manifest, run.manifestSha256);
  assert.equal(programBodyCount(manifest), 2);
  const [chunk, output] = saved.bodies;
  assert.deepEqual(
    saved.bodies.map((r) => r.position),
    [0, 3],
  );
  const { captures: restored, programPayload } = decodeRecipeCapturePayload(manifest, [
    output,
    chunk,
  ]);
  assert.deepEqual(restored, captures);
  assert.equal(programPayload, payload);
  const verified = await verifyRetainedProgramCaptures(
    binding,
    recipe,
    run.manifestSha256,
    manifest,
    restored,
    run.recordedAt.toISOString(),
    programPayload,
  );
  assert.equal(verified.status, "verified");
  assert.deepEqual(verified.programResult, result);
  assert.deepEqual(verified.verificationResult, verification);
  const corrupt = (row, byte) => ({ ...row, body: Buffer.from(row.body).fill(byte, 0, 1) });
  for (const rows of [
    [chunk],
    [chunk, chunk],
    [chunk, output, output],
    [chunk, { ...output, position: 1 }],
    [corrupt(chunk, 0xff), output],
    [corrupt(chunk, 65), output],
    [chunk, corrupt(output, 65)],
  ])
    assert.equal(decodeRecipeCapturePayload(manifest, rows), null);
});

test("page authority, ordering, receipt replay, expiry and ordinary limits fail closed", async () => {
  const captures = pages();
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const prepare = (acquisition) =>
    prepareProgramCaptureSet(binding, recipe, captures, expiry, acquisition, program, proof);
  const { manifest, sha256 } = prepare(receipts);
  const { pageSequence, ...direct } = binding;
  assert.equal(programAcquisitionMatches(direct, manifest.documents, undefined, true), false);
  assert.equal(programAcquisitionMatches(binding, manifest.documents), false);
  assert.equal(
    programAcquisitionMatches(
      { ...binding, pageSequence: { ...pageSequence, maxPages: 5 } },
      manifest.documents,
      undefined,
      true,
    ),
    false,
  );
  assert.throws(() => prepareProgramCaptureSet(binding, recipe, captures, expiry, receipts));
  assert.throws(() => prepare(receipts.toReversed()));
  assert.throws(() => prepare(receipts.slice(1)));
  for (const change of [
    { contentType: null },
    { contentType: "text/html" },
    { status: 204 },
    { finalUrl: origin + "/other/" },
  ])
    assert.throws(() => prepare(receipts.map((r, i) => (i === 2 ? { ...r, ...change } : r))));
  const verify = (docs, source = binding) =>
    verifySealedProgramCaptures(source, recipe, sha256, manifest, docs, now, payload, proof);
  assert.equal(verify(captures, direct).status, "invalid");
  assert.equal(verify(captures.toReversed()).status, "invalid");
  assert.equal(verify(captures.slice(0, -1)).reason, "missingDocument");
  assert.equal(verify(captures.with(3, captures[4])).status, "invalid");
  assert.equal(verify(captures.with(4, { ...captures[4], body: "changed" })).status, "invalid");
  assert.equal(
    verifySealedProgramCaptures(binding, recipe, sha256, manifest, captures, now, payload).status,
    "invalid",
  );
  assert.equal(
    (
      await verifyRetainedProgramCaptures(
        binding,
        recipe,
        sha256,
        manifest,
        captures,
        expiry,
        payload,
      )
    ).reason,
    "expired",
  );
  const compact = captureStorageManifest(manifest);
  // Even a freshly sealed set cannot invent an anchor missing from the recorded parent.
  const replacement = links.replace("/posts/two/", "/posts/old/");
  const forgedParent = structuredClone(manifest);
  forgedParent.documents[1].sha256 = sha256Text(replacement);
  const changed = captures.with(1, { ...captures[1], body: replacement });
  const rechecked = await verifyRetainedProgramCaptures(
    binding,
    recipe,
    sha256Text(JSON.stringify(forgedParent)),
    forgedParent,
    changed,
    now,
    payload,
  );
  assert.equal(rechecked.status, "invalid");
  for (const field of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    const tampered = structuredClone(compact);
    tampered.documents[2][field] = 44;
    assert.equal(readSealedRecipeManifest(tampered, sha256), null);
  }
  for (const candidate of [
    { ...manifest, pageSequence: undefined },
    { ...manifest, pageSequence: false },
    { ...compact, pageSequence: undefined },
    { ...manifest, documents: manifest.documents.with(5, manifest.documents[2]) },
    {
      ...manifest,
      documents: manifest.documents.map((doc) => ({ ...doc, bytes: SEQUENCE_PAGE_BYTES })),
    },
    {
      ...manifest,
      documents: manifest.documents.with(3, { ...manifest.documents[3], observedAt: expiry }),
    },
  ])
    assert.equal(readSealedRecipeManifest(candidate, sha256Text(JSON.stringify(candidate))), null);
  const directSeal = prepareProgramCaptureSet(
    direct,
    recipe,
    captures.slice(0, 1),
    expiry,
    receipts.slice(0, 1),
    program,
  );
  assert.equal("pageSequence" in directSeal.manifest, false);
  assert.equal(captureStorageManifest(directSeal.manifest), directSeal.manifest);
  assert.equal(
    decodeRecipeCapturePayload(directSeal.manifest, [
      { position: 0, body: Buffer.from("entry") },
      { position: 1, body: Buffer.from(payload) },
    ]).programPayload,
    payload,
  );
  const forged = { ...directSeal.manifest, pageSequence: true };
  assert.equal(
    verifySealedProgramCaptures(
      direct,
      recipe,
      sha256Text(JSON.stringify(forged)),
      forged,
      captures.slice(0, 1),
      now,
      payload,
    ).status,
    "invalid",
  );
});

test("many tiny pages retain their individual storage charges and fit the JSONB manifest limit", async () => {
  const captures = pages();
  const proof = await proveProgramHtmlChainCaptures(binding, captures);
  const room = 256 * 1024 * 1024 - captures.length * 32 * 1024;
  await assert.rejects(
    storeApprovedProgramControl(store(room + 1).db, scope, captures, receipts, now, proof),
    (error) => error instanceof CaptureQuotaError && error.quota === "global",
  );
  await storeApprovedProgramControl(store(room).db, scope, captures, receipts, now, proof);
  const sourceRoom = 214 * 1024 * 1024 - captures.length * 32 * 1024;
  const replace = (bytes) =>
    storeApprovedProgramControl(store(room, bytes).db, scope, captures, receipts, now, proof);
  await replace(sourceRoom);
  await assert.rejects(
    replace(sourceRoom + 1),
    (error) => error instanceof CaptureQuotaError && error.quota === "source",
  );
  const { manifest } = prepareProgramCaptureSet(
    binding,
    recipe,
    captures,
    expiry,
    receipts,
    program,
    proof,
  );
  function many(count, padding = "") {
    const documents = Array.from({ length: count }, (_, index) => {
      const doc = manifest.documents[0];
      const url = index ? origin + "/posts/" + padding + index + "/" : doc.url;
      return { ...doc, url, acquisition: { ...doc.acquisition, requestedUrl: url, finalUrl: url } };
    });
    return { ...manifest, documents };
  }
  const full = many(96);
  const digest = sha256Text(JSON.stringify(full));
  const stored = captureStorageManifest(full);
  assert.equal(readSealedRecipeManifest(stored, digest)?.documents.length, 96);
  assert.equal(readSealedRecipeManifest(many(97), sha256Text(JSON.stringify(many(97)))), null);
  const tooLarge = many(96, "x".repeat(180));
  assert.equal(
    readSealedRecipeManifest(
      captureStorageManifest(tooLarge),
      sha256Text(JSON.stringify(tooLarge)),
    ),
    null,
  );
});

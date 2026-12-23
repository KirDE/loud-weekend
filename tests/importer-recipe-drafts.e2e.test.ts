import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Prisma } from "@prisma/client";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import {
  GET as importAgentGet,
  POST as importAgentPost,
} from "../app/api/ingestion/agent/route.ts";
import { isPrismaSerializationConflict } from "../lib/prisma-errors.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
  pinActiveRecipe,
} from "../lib/ingestion/recipes/activation.ts";
import {
  claimDueSources,
  claimNextDueSource,
  claimRecipeSourceLease,
  completeRecipeSourceLease,
  completeSourceLease,
  markDeprecatedSources,
  releaseOwnedSourceLease,
  renewSourceLease,
} from "../lib/ingestion/lease.ts";
import {
  purgeExpiredRecipeCaptureBatch,
  purgeExpiredRecipeCaptureBodies,
  replayStoredRecipeCaptures,
  storeRecipeCaptures,
  storeWorkerRecipeCaptures,
} from "../lib/ingestion/recipes/capture-store.ts";
import {
  readSealedRecipeManifest,
  replaySealedRecipe,
  sealRecipeCaptures,
} from "../lib/ingestion/recipes/sealed-replay.ts";
import {
  inspectRecipeReviewInput,
  lockCompletedRecipeCandidate,
  inspectStagedRecipeReview,
  lockRecipeReviewInput,
} from "../lib/ingestion/recipes/review-preflight.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  approveRecipeTicketStatus,
  recipeTicketApprovalAction,
} from "../lib/ingestion/recipes/review-ticket-approval.ts";
import {
  approveRecipeHeadlinerAdditions,
  approveRecipeRosterAdditions,
  recipeHeadlinerApprovalAction,
  recipeRosterApprovalAction,
} from "../lib/ingestion/recipes/review-roster-approval.ts";
import {
  lockRecipeHeadlinerEvidence,
  lockRecipeHeadlinerPlan,
} from "../lib/ingestion/recipes/review-headliner-plan.ts";
import { lockRecipeRosterPlan } from "../lib/ingestion/recipes/review-roster-plan.ts";
import { lockRecipeTicketPlan } from "../lib/ingestion/recipes/review-ticket-plan.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import {
  drainImportEvents,
  prepareImportEvent,
  verifyDispatchEvent,
  type DispatchEvent,
} from "../lib/ingestion/import-events.ts";
import {
  claimParserRepair,
  configureParserRepair,
  configureParserRepairSource,
  enqueueParserRepair,
  listParserRepairs,
} from "../lib/ingestion/parser-repairs.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { observeRecipeEarly } from "../lib/ingestion/recipes/early-observation.ts";
import { earlyObservationPauseKey } from "../lib/ingestion/recipes/early-observation-receipt.ts";
import { readRecipeImportEvent } from "../lib/ingestion/recipes/import-event.ts";
import { inspectProgramShadow, inspectRecipeShadow } from "../lib/ingestion/recipes/shadow.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { runClaimedRecipe } from "../lib/ingestion/recipes/run-claimed-recipe.ts";
import { createPostgresRecipeOriginBudget } from "../lib/ingestion/recipes/postgres-origin-budget.ts";
import {
  completeStagedRecipeReview,
  stageRecipeReview,
  stageWorkerRecipeReview,
} from "../lib/ingestion/recipes/review-staging.ts";
import {
  approveRecipeLineup,
  inspectRecipeLineupIdentities,
} from "../lib/ingestion/recipes/review-lineup.ts";
import {
  approveRecipeOrganizer,
  inspectRecipeOrganizerEvent,
} from "../lib/ingestion/recipes/review-organizer.ts";
import {
  organizerApprovalAction,
  recordRecipeApproval,
} from "../lib/ingestion/recipes/review-receipt.ts";
import { rejectRecipeReview } from "../lib/ingestion/recipes/review-rejection.ts";
import { supersedeRecipeReview } from "../lib/ingestion/recipes/review-supersession.ts";
// @ts-expect-error Legacy review queue CLI is implemented as an untyped ES module.
import { readReviewQueue } from "../lib/ingestion/review-queue.mjs";
import { ingestionQueries } from "../lib/ingestion/repository.ts";
import { claimAgentIssue, inspectSource, listAgentIssues } from "../lib/ingestion/agent-issues.ts";
import {
  publishIngestionResult,
  publishReviewedHeadlinerAdditions,
  publishReviewedRosterAdditions,
} from "../lib/catalog/publication.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import {
  diffRecipeDrafts,
  previewRecipeDraft,
  registerRecipeDraft,
  replayRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import {
  datedLineupFixtureBinding,
  datedLineupFixtureHtml,
  datedLineupFixtureRecipe,
  datedLineupFixtureUrl,
} from "./support/recipe-lineup-cards.ts";
import {
  organizerFixtureBinding,
  organizerFixtureName,
  organizerFixtureRecipe,
  organizerTermsHtml,
  organizerTermsUrl,
} from "./support/recipe-organizer.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The immutable fixture is the last suite before CI discards its disposable database.
const db = createPrismaClient();
test.after(() => db.$disconnect());
test.before(async () => {
  if (!process.env.TEST_DB_TIMEZONE) return;
  const [row] = await db.$queryRaw<[{ zone: string }]>`SELECT current_setting('TimeZone') AS zone`;
  assert.equal(row.zone, process.env.TEST_DB_TIMEZONE);
});

test("serialization conflict classification handles both Prisma and raw PostgreSQL errors", () => {
  const requestError = (code: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError("fixture", { code, meta, clientVersion: "fixture" });
  assert.equal(isPrismaSerializationConflict(requestError("P2034")), true);
  assert.equal(isPrismaSerializationConflict(requestError("P2010", { code: "40001" })), true);
  const wrapped = (originalCode: string) =>
    requestError("P2010", { driverAdapterError: { cause: { originalCode } } });
  assert.equal(isPrismaSerializationConflict(wrapped("40001")), true);
  assert.equal(isPrismaSerializationConflict(wrapped("42P01")), false);
  assert.equal(isPrismaSerializationConflict(new Error("serialization failure")), false);
});

async function createFixture(key: string) {
  const origin = "https://recipe.example.test";
  const festival = await db.festival.create({
    data: {
      slug: `recipe-draft-${key}`,
      name: "Synthetic Recipe Draft",
      officialUrl: origin,
      country: "Testland",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-01-01"),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = festival.editions;
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: festival.slug,
      url: origin + "/edition",
      editionId: edition.id,
      editionYear: edition.year,
      strategies: ["manual_review"],
      refreshPolicy: "weekly",
    },
  });
  const admin = await db.user.create({
    data: { email: `recipe-admin-${key}@example.test`, role: "ADMIN" },
  });
  const user = await db.user.create({ data: { email: `recipe-viewer-${key}@example.test` } });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const makeBinding = (revision: number, route = "/lineup") => ({
    version: 1,
    bindingId: "fixture",
    revision,
    editionYear: 2027,
    origin,
    entryPath: "/edition",
    documentPaths: ["/edition", route],
  });
  const makeRecipe = (revision: number, selector: string, route = "/lineup") => ({
    version: 1,
    recipeId: "fixture",
    revision,
    steps: [
      {
        id: "page",
        access: { kind: "entry" },
        format: "html",
        edition: { kind: "html", selector: "#year" },
        fields: {},
      },
      {
        id: "lineup",
        access: { kind: "link", from: "page", selector: "#lineup-link", targetPath: route },
        format: "html",
        edition: { kind: "html", selector: "#year" },
        fields: { lineup: { kind: "html", selector } },
      },
    ],
  });
  return { origin, festival, edition, source, admin, user, scope, makeBinding, makeRecipe };
}

function lineupCaptures(origin: string, url: string) {
  return [
    {
      url,
      format: "html" as const,
      observedAt: "2026-12-01T10:00:00.000Z",
      body: '<h1 id="year">2027</h1><a id="lineup-link" href="/lineup">Lineup</a>',
    },
    {
      url: origin + "/lineup",
      format: "html" as const,
      observedAt: "2026-12-01T10:01:00.000Z",
      body: '<h1 id="year">2027</h1><p class="old">One</p><p class="new">Two</p>',
    },
  ];
}

test("parser programs keep exact code in immutable database recipe revisions", async () => {
  const { origin, source, scope, user, makeBinding } = await createFixture("parser-program");
  const binding = makeBinding(1);
  const first = {
    version: 2,
    recipeId: "existing-parser",
    revision: 1,
    engine: "quickjs-wasm-v1",
    source: 'function parse(input) { return { lineup: ["First"] }; } /* \\u0000 */\n',
  };
  const second = { ...first, revision: 2, source: first.source.replace("First", "Second") };
  const validated = validateStoredRecipeDraft(binding, first);
  assert.equal(validated.kind, "program");
  const withNul = { ...first, source: first.source + "\u0000" };
  assert.throws(() => validateStoredRecipeDraft(binding, withNul), /without NUL/);
  await assert.rejects(registerRecipeDraft(db, scope, binding, withNul), /without NUL/);
  const original = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });

  await assert.rejects(
    registerRecipeDraft(db, { ...scope, actorId: user.id }, binding, first),
    /requires an administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(
      db,
      scope,
      { ...binding, documentPaths: ["/wrong"], entryPath: "/wrong" },
      first,
    ),
    /registered source and edition/,
  );
  assert.equal((await registerRecipeDraft(db, scope, binding, first)).revision, 1);
  assert.equal(
    (await registerRecipeDraft(db, { ...scope, draftRevision: 2 }, binding, second)).revision,
    2,
  );
  await assert.rejects(
    registerRecipeDraft(db, { ...scope, draftRevision: 3 }, binding, {
      ...second,
      source: first.source,
    }),
    /already identifies different/i,
  );

  const where = { sourceId: source.id };
  const rows = await db.importerRecipeDraft.findMany({ where, orderBy: { revision: "asc" } });
  assert.deepEqual(
    rows.map(({ recipe }) => recipe),
    [first, second],
  );
  const captures = lineupCaptures(origin, source.url);
  const before = await previewRecipeDraft(db, { ...where, revision: 1 }, captures);
  const after = await previewRecipeDraft(db, { ...where, revision: 2 }, [...captures].reverse());
  assert("value" in before && "value" in after);
  assert.deepEqual(before.value, { lineup: ["First"] });
  assert.deepEqual(after.value, { lineup: ["Second"] });
  assert.notEqual(before.programSha256, after.programSha256);
  const foreign = { ...captures[0], url: "https://foreign.example.test/edition" };
  await assert.rejects(
    previewRecipeDraft(db, { ...where, revision: 1 }, [captures[0], foreign]),
    /unauthorized or duplicate capture/,
  );
  await assert.rejects(
    previewRecipeDraft(db, { ...where, revision: 1 }, [captures[1]]),
    /needs the exact entry capture/,
  );
  await assert.rejects(
    db.importerRecipeDraft.updateMany({
      where: { ...where, revision: 1 },
      data: { recipe: second },
    }),
    /immutable/,
  );
  const audit = await db.adminAuditEntry.findMany({
    where: { resourceKey: source.id, action: "importer.recipe.draft.registered" },
  });
  assert.deepEqual(
    audit.find(
      ({ afterValue }) =>
        typeof afterValue === "object" &&
        afterValue &&
        "revision" in afterValue &&
        afterValue.revision === 1,
    )?.afterValue,
    { editionId: scope.editionId, revision: 1, programSha256: validated.programSha256 },
  );
  assert.deepEqual(await db.festivalSource.findUnique({ where: { id: source.id } }), original);
  assert.equal(await db.importerRecipeActivation.count({ where }), 0);
  assert.equal(await db.recipeAttemptPin.count({ where }), 0);
});

test("drafts pin independent immutable component revisions through activation and rollback", async () => {
  const { origin, source, scope, makeBinding, makeRecipe } =
    await createFixture("component-revisions");
  const binding = makeBinding(1);
  const first = makeRecipe(1, ".old");
  const second = makeRecipe(2, ".new");
  const captures = lineupCaptures(origin, source.url);
  const register = (draftRevision: number, b = binding, r = second) =>
    registerRecipeDraft(db, { ...scope, draftRevision }, b, r);
  await registerRecipeDraft(db, scope, binding, first);
  await assert.rejects(registerRecipeDraft(db, scope, binding, second), /draft revision/i);
  assert.equal((await register(10)).revision, 10);
  assert.equal((await register(11, makeBinding(3))).revision, 11);

  await assert.rejects(
    register(12, { ...binding, documentPaths: [...binding.documentPaths, "/archive"] }),
    /already identifies different/i,
  );
  await assert.rejects(
    register(13, binding, makeRecipe(2, ".old")),
    /already identifies different/i,
  );
  const raced = await Promise.allSettled([
    register(14, binding, makeRecipe(3, ".new")),
    register(15, binding, makeRecipe(3, ".old")),
  ]);
  assert.equal(raced.filter(({ status }) => status === "fulfilled").length, 1);
  const loser = raced.find((result) => result.status === "rejected");
  assert.ok(loser?.status === "rejected");
  assert.ok(
    isPrismaSerializationConflict(loser.reason) ||
      /already identifies different/i.test(loser.reason.message),
    String(loser.reason),
  );

  const activate = (expectedGeneration: number, revision: number) =>
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration,
      target: { revision, captures },
      reason: "Verify independent revisions",
    });
  await activate(0, 10);
  const pinned = await pinActiveRecipe(db, source.id);
  assert.equal(pinned?.revision, 10);
  assert.equal(pinned?.binding.revision, 1);
  assert.equal(pinned?.recipe.revision, 2);
  const preview = (revision: number) =>
    replayRecipeDraft(db, { sourceId: source.id, revision }, captures);
  assert.deepEqual((await preview(10)).observations.lineup?.value, ["Two"]);
  await activate(1, 1);
  assert.equal((await pinActiveRecipe(db, source.id))?.revision, 1);
  assert.deepEqual((await preview(1)).observations.lineup?.value, ["One"]);
  assert.deepEqual((await preview(10)).observations.lineup?.value, ["Two"]);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { resourceKey: source.id, action: "importer.recipe.draft.registered" },
    }),
    4,
  );
});

test("registered program shadow replays an exact direct entry without selecting it", async () => {
  const { scope, makeBinding, source, user, festival } = await createFixture(
    "diagnostic-" + randomUUID(),
  );
  const origin = "https://shadow-" + randomUUID() + ".example.test";
  const binding = { ...makeBinding(1), origin, documentPaths: ["/edition"] };
  await db.festival.update({ where: { id: festival.id }, data: { officialUrl: origin } });
  const recipe = {
    version: 2,
    recipeId: "direct",
    revision: 1,
    engine: "quickjs-wasm-v1",
    source: "function parse({documents: [d]}) { return {candidate: {bytes: d.body}}; }",
  };
  const where = { id: source.id };
  const snapshot = await db.festivalSource.update({
    where,
    data: {
      url: origin + "/edition",
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      nextRunAt: new Date(Date.now() + 86400000),
    },
  });
  const registered = await registerRecipeDraft(db, scope, binding, recipe);
  assert("auditId" in registered);
  const body = "<p>Official entry 2027</p>";
  const draft = validateStoredRecipeDraft(binding, recipe);
  assert.equal(draft.kind, "program");
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(snapshot, 1, draft);
  const pins = {
    sourceId: source.id,
    editionId: scope.editionId,
    revision: 1,
    registrationAuditId: registered.auditId,
    programSha256: draft.programSha256,
    sourceSha256,
    pairSha256,
    selection: { generation: 0, revision: null },
  };
  const requests: string[] = [];
  const mock = () => async (url: string) => {
    requests.push(url);
    return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  };
  const inspect = (input: unknown = pins) => inspectProgramShadow(db, scope.actorId, input, mock);
  await assert.rejects(
    inspectRecipeShadow(db, { ...scope, revision: 1 }, mock),
    /declarative path/,
  );
  await assert.rejects(inspectProgramShadow(db, user.id, pins, mock), /administrator/);
  for (const changed of [
    { url: snapshot.url },
    { actorId: scope.actorId },
    { editionId: "another" },
    { registrationAuditId: "missing" },
    { revision: 2 },
    { sourceSha256: "1".repeat(64) },
    { programSha256: "2".repeat(64) },
    { pairSha256: "3".repeat(64) },
    { selection: { generation: 1, revision: null } },
    { selection: { generation: 0, revision: 1 } },
  ])
    await assert.rejects(inspect({ ...pins, ...changed }));
  assert.deepEqual(requests, []);
  await db.festival.update({
    where: { id: festival.id },
    data: { officialUrl: "https://another.example.test" },
  });
  await assert.rejects(inspect(), /unavailable/);
  await db.festival.update({
    where: { id: festival.id },
    data: { officialUrl: "https://example.test" },
  });
  await assert.rejects(inspect(), /unavailable/);
  assert.deepEqual(requests, []);
  await db.festival.update({ where: { id: festival.id }, data: { officialUrl: origin } });
  const linked = { ...binding, revision: 2, documentPaths: ["/edition", "/disallowed"] };
  const other = await registerRecipeDraft(db, scope, linked, { ...recipe, revision: 2 });
  assert("auditId" in other);
  await assert.rejects(
    inspect({ ...pins, revision: 2, registrationAuditId: other.auditId }),
    /direct program/,
  );
  const result = await inspect();
  assert.equal(result.status, "captured");
  assert.deepEqual(requests, [snapshot.url]);
  assert.deepEqual(result.pins, pins);
  assert.equal(result.contentHash, createHash("sha256").update(body).digest("hex"));
  assert.equal(result.captures[0].body, body);
  assert.deepEqual(result.acquisition, [
    {
      requestedUrl: snapshot.url,
      finalUrl: snapshot.url,
      status: 200,
      contentType: "text/html",
      redirects: [],
    },
  ]);
  assert.deepEqual(result.preview, {
    status: "parsed",
    programSha256: pins.programSha256,
    value: { candidate: { bytes: body } },
  });
  assert.deepEqual(await db.festivalSource.findUnique({ where }), snapshot);
  assert.equal(await db.importerRecipeActivation.count({ where: { sourceId: source.id } }), 0);
  assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
  for (const [data, reason] of [
    [Buffer.alloc(10 * 1024 * 1024 + 1), "bodyTooLarge"],
    [Buffer.from([0xff]), "invalidEncoding"],
  ] as const) {
    const invalid = await inspectProgramShadow(
      db,
      scope.actorId,
      pins,
      () => async () => new Response(data, { headers: { "content-type": "text/html" } }),
    );
    assert.deepEqual(invalid, { status: "unavailable", failures: [{ stepId: "entry", reason }] });
  }
  await assert.rejects(
    inspectProgramShadow(
      db,
      scope.actorId,
      pins,
      () => async () => new Response("{}", { headers: { "content-type": "application/json" } }),
    ),
    /direct HTML/,
  );
  await assert.rejects(
    inspectProgramShadow(db, scope.actorId, pins, () => async () => {
      await db.festivalSource.update({
        where,
        data: { nextRunAt: new Date(Date.now() + 3600000) },
      });
      return new Response(body, { headers: { "content-type": "text/html" } });
    }),
    /changed during shadow/,
  );
  const taken = await createPostgresRecipeOriginBudget(db)(origin);
  assert("finish" in taken);
  try {
    assert.deepEqual(await inspect(), {
      status: "unavailable",
      failures: [{ stepId: "entry", reason: "originBusy" }],
    });
  } finally {
    await taken.finish(undefined);
  }
  for (const [status, headers] of [
    [302, { location: origin + "/other" }],
    [429, { "retry-after": "120" }],
  ] as const) {
    const failure = await inspectProgramShadow(
      db,
      scope.actorId,
      pins,
      () => async () => new Response(null, { status, headers }),
    );
    assert.deepEqual(failure, {
      status: "unavailable",
      failures: [{ stepId: "entry", reason: "http", status }],
    });
  }
  const paused = await inspect();
  assert.equal(paused.status, "unavailable");
  assert.equal(paused.failures[0].reason, "originPaused");
  await checkProgramShadowOperator(pins, paused);
  assert.deepEqual(requests, [snapshot.url]);
  await db.festivalSource.update({ where, data: { consecutiveFailures: 1 } });
  await assert.rejects(inspect(), /unavailable/);
  await db.festivalSource.update({
    where,
    data: {
      consecutiveFailures: 0,
      leaseOwner: "other",
      leaseExpiresAt: new Date(Date.now() + 60000),
    },
  });
  await assert.rejects(inspect(), /unavailable/);
  await db.festivalSource.update({
    where,
    data: { enabled: false, leaseOwner: null, leaseExpiresAt: null },
  });
});

async function checkProgramShadowOperator(pins: { sourceId: string }, paused: object) {
  const release = "d".repeat(40);
  const health = createServer((req, res) => {
    assert.equal(req.url, "/api/health/deployment/");
    res.end(JSON.stringify({ commit: release }));
  }).listen(0, "127.0.0.1");
  await once(health, "listening");
  const addr = health.address();
  assert(addr && typeof addr !== "string");
  const invoke = (input: object) => {
    const result = promisify(execFile)(
      process.execPath,
      ["scripts/admin-operator.mjs", "shadow-program"],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          PORT: String(addr.port),
          DEPLOYED_COMMIT: release,
        },
        windowsHide: true,
        timeout: 15000,
      },
    );
    result.child.stdin!.end(JSON.stringify(input));
    return result;
  };
  try {
    await db.user.upsert({
      where: { id: OPERATOR_ID },
      create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "USER" },
      update: { role: "USER" },
    });
    await assert.rejects(invoke({ ...pins, release }), { code: 1, stdout: "" });
    await db.user.update({ where: { id: OPERATOR_ID }, data: { role: "ADMIN" } });
    await assert.rejects(invoke({ ...pins, release: "0".repeat(40) }), { code: 1, stdout: "" });
    await assert.rejects(invoke({ ...pins, release, url: "https://other.example.test/" }), {
      code: 1,
      stdout: "",
    });
    await assert.rejects(invoke({ ...pins, release }), {
      code: 3,
      stdout: JSON.stringify({ deployment: release, ...paused }) + "\n",
      stderr: "",
    });
    const audit = await db.adminAuditEntry.findMany({
      where: { actorId: OPERATOR_ID, detail: { path: ["sourceId"], equals: pins.sourceId } },
      select: { action: true, detail: true },
      orderBy: { createdAt: "asc" },
    });
    const detail = {
      method: "shadow-program",
      sourceId: pins.sourceId,
      revision: 1,
      deployment: release,
    };
    assert.deepEqual(audit, [
      { action: "admin.operator.dispatched", detail },
      { action: "admin.operator.finished", detail: { ...detail, status: "unavailable" } },
    ]);
  } finally {
    health.close();
  }
}

test("shadow uses the shared transport budget without changing ingestion or publication state", async () => {
  const { source, user, scope, makeBinding, makeRecipe } = await createFixture("shadow");
  const origin = "https://shadow.example.test";
  const url = origin + "/edition";
  await db.festivalSource.update({ where: { id: source.id }, data: { url } });
  await registerRecipeDraft(db, scope, { ...makeBinding(1), origin }, makeRecipe(1, ".old"));
  const documents = lineupCaptures(origin, url);
  const requests: string[] = [];
  const input = { actorId: scope.actorId, sourceId: source.id, revision: 1 };
  const mock = () => async (target: string) => {
    requests.push(target);
    const document = documents.find(({ url }) => url === target);
    assert.ok(document);
    return new Response(Buffer.from(document.body));
  };
  const tables = [
    "FestivalSource",
    "FestivalEdition",
    "EditionOrganizer",
    "LineupEntry",
    "ImporterRecipeDraft",
    "ImporterRecipeActivation",
    "RecipeAttemptPin",
    "ImporterRecipeCaptureRun",
    "ImporterRecipeCaptureBody",
    "IngestionRun",
    "IngestionSourceState",
    "IngestionAttempt",
    "IngestionCandidate",
    "IngestionEvidence",
    "IngestionDiff",
    "AdminAuditEntry",
    "CatalogPublication",
    "IngestionNotificationOutbox",
    "CatalogPlaylistRefresh",
    "FestivalPlaylist",
    "NotificationEvent",
  ];
  const digests = tables.map(
    (table) => Prisma.sql`
    SELECT ${table}::text AS name,
      md5(coalesce(string_agg(to_jsonb(row)::text, ',' ORDER BY to_jsonb(row)::text), '')) AS digest
    FROM ${Prisma.raw('"' + table + '"')} AS row
  `,
  );
  const snapshot = () => db.$queryRaw`${Prisma.join(digests, " UNION ALL ")} ORDER BY name`;

  const before = await snapshot();
  await assert.rejects(
    inspectRecipeShadow(db, { ...input, actorId: user.id }, mock),
    /administrator/,
  );
  await assert.rejects(inspectRecipeShadow(db, { ...input, revision: 2 }, mock), /missing/);
  assert.deepEqual(requests, []);

  const result = await inspectRecipeShadow(db, input, mock);
  assert.equal(result.mode, "shadow");
  assert.equal(result.collection, "success");
  assert.deepEqual(result.replay.observations.lineup?.value, ["One"]);
  assert.deepEqual(
    requests,
    documents.map(({ url }) => url),
  );
  assert.ok(!JSON.stringify(result).includes(documents[0].body));

  const slot = await createPostgresRecipeOriginBudget(db)(origin);
  assert.ok("finish" in slot);
  try {
    const busy = await inspectRecipeShadow(db, input, mock);
    assert.deepEqual(busy.failures, [{ reason: "originBusy", stepId: "page" }]);
    assert.equal(busy.collection, "fetch_error");
  } finally {
    await slot.finish();
  }
  assert.equal(requests.length, 2);

  const limited = await inspectRecipeShadow(
    db,
    input,
    () => async () => new Response(null, { status: 429, headers: { "Retry-After": "120" } }),
  );
  assert.deepEqual(limited.failures, [{ reason: "http", status: 429, stepId: "page" }]);
  assert.equal(limited.replay.requiredCollectionComplete, false);
  assert.equal(limited.replay.steps[1].outcome, "notAttempted");
  const paused = await createPostgresRecipeOriginBudget(db)(origin);
  assert.ok("reason" in paused && paused.reason === "originPaused");
  assert.deepEqual(await snapshot(), before);

  await db.festivalSource.update({ where: { id: source.id }, data: { url: origin + "/other" } });
  await assert.rejects(inspectRecipeShadow(db, input, mock), /registered source and edition/);
  assert.equal(requests.length, 2);
});

async function isolateDueSources(t: import("node:test").TestContext) {
  // Quality runs this suite after the seeded worker tests. A bound manual
  // claim can ignore other sources, but the real scheduler cannot.
  const previous = await db.$queryRaw<{ id: string }[]>`
    UPDATE "FestivalSource" SET enabled = false WHERE enabled = true RETURNING id
  `;
  t.after(async () => {
    if (previous.length === 0) return;
    await db.$executeRaw`
      UPDATE "FestivalSource" SET enabled = true
      WHERE id IN (${Prisma.join(previous.map(({ id }) => id))})
    `;
  });
}

test("native due selection fences the manual legacy claim across activation and rollback", async (t) => {
  await isolateDueSources(t);
  const { origin, source, scope, makeBinding, makeRecipe } =
    await createFixture("native-selection");
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const options = () => ({ owner: randomUUID(), now: new Date(), ttlMs: 120_000 });
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const target = { revision: 1, captures: lineupCaptures(origin, source.url) };
  const change = {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise the scheduler handoff",
    target,
  };
  const manual = () => claimDueSources(db, { ...options(), limit: 1, manualSource: scope });

  const legacy = await claimNextDueSource(db, options());
  assert.equal(legacy?.kind, "legacy");
  assert.equal(legacy?.lease.id, source.id);
  assert(legacy);
  await assert.rejects(changeRecipeActivation(db, change), /live legacy lease/);
  assert.equal(await pinActiveRecipe(db, source.id), null);
  assert.equal(await findRecipeActivationReceipt(db, change), null);
  assert.equal(await releaseOwnedSourceLease(db, legacy.lease), true);

  const first = await changeRecipeActivation(db, change);
  assert.deepEqual(await manual(), []);
  const selected = await claimNextDueSource(db, options());
  assert(selected?.kind === "recipe");
  assert.equal(selected.lease.id, source.id);
  assert.equal(selected.pin.revision, 1);
  assert.equal(selected.pin.generation, first.generation);
  assert.equal(
    (await db.festivalSource.findUniqueOrThrow({ where })).leaseRecipeAttemptId,
    selected.pin.attemptId,
  );
  assert.equal(await claimNextDueSource(db, options()), null);
  await changeRecipeActivation(db, {
    ...change,
    target: null,
    expectedGeneration: first.generation,
  });
  assert.equal(
    await claimNextDueSource(db, options()),
    null,
    "rollback does not steal a live recipe lease",
  );
  assert.deepEqual(await manual(), []);
  const finish = { ...selected.lease, now: new Date(), outcome: "success" as const };
  assert.equal(await completeRecipeSourceLease(db, finish, selected.pin), false);
  assert.equal(await releaseOwnedSourceLease(db, selected.lease), true);
  const restored = await claimNextDueSource(db, options());
  assert(restored?.kind === "legacy");
  assert.equal(restored.lease.id, source.id);
  assert.equal(await releaseOwnedSourceLease(db, restored.lease), true);
});

test("recipe activation and rollback are audited without catalogue writes", async () => {
  const { origin, festival, edition, source, admin, user, scope, makeBinding, makeRecipe } =
    await createFixture("audit");
  await assert.rejects(
    registerRecipeDraft(db, { ...scope, actorId: user.id }, makeBinding(1), makeRecipe(1, ".old")),
    /requires an administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(db, scope, { ...makeBinding(1), editionYear: 2028 }, makeRecipe(1, ".old")),
    /registered source and edition/,
  );
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  await assert.rejects(registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".new")));
  await registerRecipeDraft(db, scope, makeBinding(2), makeRecipe(2, ".new"));
  const alternateRoute = "/new-lineup";
  await registerRecipeDraft(
    db,
    scope,
    makeBinding(3, alternateRoute),
    makeRecipe(3, ".new", alternateRoute),
  );
  await assert.rejects(
    db.importerRecipeDraft.updateMany({ data: { editionId: "foreign" } }),
    /immutable/,
  );

  const schedule = {
    cadenceSeconds: 86400,
    nextRunAt: new Date("2027-01-03T00:00:00.000Z"),
    lastSuccessAt: new Date("2026-12-01T10:00:00.000Z"),
    consecutiveFailures: 3,
    lastError: "fetch_error",
    failureStartedAt: new Date("2026-12-02T10:00:00.000Z"),
  };
  await db.festivalSource.update({
    where: { id: source.id },
    data: { ...schedule, parserKey: "manual_review" },
  });
  const state = async () => ({
    source: await db.festivalSource.findUnique({ where: { id: source.id } }),
    audit: await db.adminAuditEntry.findMany({
      where: { resourceKey: source.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    attempts: await db.ingestionAttempt.count({ where: { festivalSlug: festival.slug } }),
    candidates: await db.ingestionCandidate.count({ where: { festivalSlug: festival.slug } }),
    lineup: await db.lineupEntry.count({ where: { editionId: edition.id } }),
  });
  const before = await state();
  assert.equal(before.audit.length, 3);
  assert(before.audit.every((event) => event.actorId === admin.id));
  const captures = lineupCaptures(origin, source.url);
  const diff = await diffRecipeDrafts(
    db,
    source.id,
    { before: 1, after: 2 },
    { mode: "shared", captures },
  );
  assert.equal(diff.captureMode, "shared");
  assert.deepEqual(diff.changedFields, ["lineup"]);
  assert.deepEqual(diff.after.observations.lineup?.value, ["Two"]);
  const older = await replayRecipeDraft(db, { sourceId: source.id, revision: 1 }, captures);
  assert.deepEqual(older.observations.lineup?.value, ["One"]);
  const alternateCaptures = captures.map((capture) => ({
    ...capture,
    url: capture.url === source.url ? source.url : origin + alternateRoute,
    body: capture.body.replace('href="/lineup"', 'href="/new-lineup"'),
    observedAt: "2026-12-01T11:00:00.000Z",
  }));
  const revisions = { before: 2, after: 3 };
  const routeDiff = await diffRecipeDrafts(db, source.id, revisions, {
    mode: "per-revision",
    before: captures,
    after: alternateCaptures,
  });
  assert.equal(routeDiff.captureMode, "per-revision");
  assert.deepEqual(routeDiff.changedFields, []);
  assert.deepEqual(routeDiff.after.observations.lineup?.value, ["Two"]);
  assert.equal(routeDiff.before.documents[1].url, origin + "/lineup");
  assert.equal(routeDiff.after.documents[1].url, origin + alternateRoute);
  assert.notEqual(
    routeDiff.before.documents[0].documentSha256,
    routeDiff.after.documents[0].documentSha256,
  );
  assert.notEqual(
    routeDiff.before.documents[1].observedAt,
    routeDiff.after.documents[1].observedAt,
  );
  await assert.rejects(
    diffRecipeDrafts(db, source.id, revisions, { mode: "shared", captures }),
    /Invalid captured document/,
  );
  await assert.rejects(
    diffRecipeDrafts(db, source.id, revisions, {
      mode: "per-revision",
      before: alternateCaptures,
      after: captures,
    }),
    /Invalid captured document/,
  );
  await assert.rejects(
    diffRecipeDrafts(db, source.id, revisions, {
      mode: "per-revision",
      before: captures,
      after: alternateCaptures.map((item) => ({
        ...item,
        body: item.body.replace("2027", "2026"),
      })),
    }),
    /edition/i,
  );
  assert.deepEqual(await state(), before);

  const change = (expectedGeneration: number, revision: number) => ({
    sourceId: source.id,
    actorId: admin.id,
    expectedGeneration,
    reason: "Validate immutable recipe fixture",
    target: { revision, captures },
  });
  assert.equal(await pinActiveRecipe(db, source.id), null);
  const original = change(0, 1);
  assert.equal(await findRecipeActivationReceipt(db, original), null);
  await assert.rejects(changeRecipeActivation(db, { ...original, reason: " " }), /audit reason/);
  await assert.rejects(
    changeRecipeActivation(db, { ...original, actorId: user.id }),
    /requires an administrator/,
  );
  await assert.rejects(changeRecipeActivation(db, change(0, 4)));
  await assert.rejects(
    changeRecipeActivation(db, { ...change(0, 1), target: { revision: 1, captures: [] } }),
    /Unexpected captured document count/,
  );
  await assert.rejects(
    changeRecipeActivation(db, {
      ...change(0, 1),
      target: {
        revision: 1,
        captures: [
          captures[0],
          { ...captures[1], observedAt: new Date(Date.now() + 86_400_000).toISOString() },
        ],
      },
    }),
    /observed after activation/,
  );
  assert.equal(await pinActiveRecipe(db, source.id), null);
  assert.deepEqual(await state(), before);

  await changeRecipeActivation(db, original);
  const firstReceipt = await findRecipeActivationReceipt(db, original);
  assert(firstReceipt);
  assert.equal(firstReceipt.generation, 1);
  assert.equal(firstReceipt.revision, 1);
  assert.equal(firstReceipt.sourceId, source.id);
  const pinned = await pinActiveRecipe(db, source.id);
  assert(pinned);
  assert.equal(pinned.recipe.revision, 1);
  assert.equal(pinned.binding.revision, 1);
  const updates = await Promise.allSettled([
    changeRecipeActivation(db, change(1, 2)),
    changeRecipeActivation(db, change(1, 2)),
  ]);
  assert.equal(updates.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal((await pinActiveRecipe(db, source.id))?.recipe.revision, 2);
  assert.equal(pinned.recipe.revision, 1);

  await changeRecipeActivation(db, change(2, 1));
  assert.equal((await pinActiveRecipe(db, source.id))?.recipe.revision, 1);
  await assert.rejects(changeRecipeActivation(db, change(1, 2)), /activation has changed/);
  await changeRecipeActivation(db, { ...change(3, 1), target: null });
  assert.equal(await pinActiveRecipe(db, source.id), null);
  await assert.rejects(changeRecipeActivation(db, change(0, 2)), /activation has changed/);

  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({
      where: { id: source.id },
      select: {
        cadenceSeconds: true,
        nextRunAt: true,
        lastSuccessAt: true,
        consecutiveFailures: true,
        lastError: true,
        failureStartedAt: true,
      },
    }),
    schedule,
    "activation and both rollback targets must not reset scheduling or failure history",
  );

  const beforeLookup = await state();
  const reversed = { ...original, target: { revision: 1, captures: captures.toReversed() } };
  assert.deepEqual(await findRecipeActivationReceipt(db, reversed), firstReceipt);
  assert.equal(
    await findRecipeActivationReceipt(db, { ...original, reason: "Different intent" }),
    null,
  );
  assert.equal(await findRecipeActivationReceipt(db, { ...original, expectedGeneration: 1 }), null);
  assert.equal(
    await findRecipeActivationReceipt(db, { ...original, sourceId: "other-source" }),
    null,
  );
  assert.equal(await findRecipeActivationReceipt(db, change(0, 2)), null);
  const changedEvidence = [
    { ...captures[0], body: captures[0].body + "<!-- different bytes -->" },
    captures[1],
  ];
  assert.equal(
    await findRecipeActivationReceipt(db, {
      ...original,
      target: { revision: 1, captures: changedEvidence },
    }),
    null,
  );
  const otherAdmin = await db.user.create({
    data: { email: "recipe-other-receipt-admin@example.test", role: "ADMIN" },
  });
  assert.equal(
    await findRecipeActivationReceipt(db, { ...original, actorId: otherAdmin.id }),
    null,
  );
  await assert.rejects(
    findRecipeActivationReceipt(db, { ...original, actorId: user.id }),
    /requires an administrator/,
  );
  const rollback = { ...change(3, 1), target: null };
  const inactive = await findRecipeActivationReceipt(db, rollback);
  assert.equal(inactive?.generation, 4);
  assert.equal(inactive?.revision, null);

  const after = await state();
  assert.deepEqual(after, beforeLookup);
  const events = after.audit.slice(before.audit.length);
  assert.equal(events.length, 4);
  assert.equal(events[0].id, firstReceipt.id);
  assert.deepEqual(
    events.map((event) => (event.beforeValue as { generation: number }).generation),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    events.map((event) => (event.afterValue as { revision: number | null }).revision),
    [1, 2, 1, null],
  );
  const expectedEvidence = captures.map(({ url, observedAt, body }, i) => ({
    url,
    observedAt,
    stepId: i === 0 ? "page" : "lineup",
    documentSha256: createHash("sha256").update(body).digest("hex"),
  }));
  assert.deepEqual(
    events.map((event) => (event.afterValue as { documents: unknown }).documents),
    [expectedEvidence, expectedEvidence, expectedEvidence, []],
  );
  assert(after.source?.legacyReviewAfter);
  assert.deepEqual(
    { ...after, audit: before.audit, source: { ...after.source, legacyReviewAfter: null } },
    before,
  );

  // Reconcile a lost rollback response after a newer operator selection.
  await changeRecipeActivation(db, change(4, 2));
  const later = await state();
  assert.deepEqual(await findRecipeActivationReceipt(db, rollback), inactive);
  await assert.rejects(changeRecipeActivation(db, rollback), /activation has changed/);
  const active = await pinActiveRecipe(db, source.id);
  assert.equal(active?.generation, 5);
  assert.equal(active?.recipe.revision, 2);
  assert.deepEqual(await state(), later);
  assert.equal(later.audit.length, after.audit.length + 1);
  assert.deepEqual(later.source?.nextRunAt, schedule.nextRunAt);
  assert.equal(later.source?.consecutiveFailures, schedule.consecutiveFailures);
});

test("draft registration keeps one submitted source, edition and administrator", async () => {
  const { scope, makeBinding, makeRecipe } = await createFixture("draft-snapshot");
  const other = await createFixture("draft-snapshot-other");
  const input = { ...scope };
  let lookupCompleted = false;
  const instrumented = db.$extends({
    query: {
      festivalSource: {
        async findUnique({ args, query }) {
          const result = await query(args);
          Object.assign(input, { ...other.scope, actorId: other.user.id });
          lookupCompleted = true;
          return result;
        },
      },
    },
  });
  const result = await registerRecipeDraft(
    instrumented as unknown as typeof db,
    input,
    makeBinding(1),
    makeRecipe(1, ".old"),
  );
  assert(lookupCompleted);
  assert.deepEqual(result, { sourceId: scope.sourceId, revision: 1 });
  const saved = await db.importerRecipeDraft.findUniqueOrThrow({
    where: { sourceId_revision: result },
  });
  assert.equal(saved.editionId, scope.editionId);
  assert.equal(await db.importerRecipeDraft.count({ where: { sourceId: other.source.id } }), 0);
  const audit = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: "importer.recipe.draft.registered", resourceKey: scope.sourceId },
  });
  assert.equal(audit.actorId, scope.actorId);
  assert.deepEqual(audit.afterValue, { revision: 1, editionId: scope.editionId });
});

test("route revisions remain replayable but only the currently registered route may be selected", async () => {
  const {
    origin,
    source,
    admin: actor,
    scope,
    makeBinding,
    makeRecipe,
  } = await createFixture("route");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const nextUrl = origin + "/replacement";
  const makeCaptures = (url: string) => [
    {
      url,
      format: "html" as const,
      observedAt: "2026-12-01T10:00:00.000Z",
      body: '<h1 id="year">2027</h1><a id="lineup-link" href="/lineup">Lineup</a>',
    },
    {
      url: origin + "/lineup",
      format: "html" as const,
      observedAt: "2026-12-01T10:01:00.000Z",
      body: '<h1 id="year">2027</h1><p class="old">One</p>',
    },
  ];
  const change = (expectedGeneration: number, revision: number, url: string) => ({
    sourceId: source.id,
    actorId: actor.id,
    expectedGeneration,
    reason: "Validate immutable recipe fixture",
    target: { revision, captures: makeCaptures(url) },
  });
  await db.festivalSource.update({
    where: { id: source.id },
    data: { url: nextUrl, parserKey: "manual_review" },
  });
  await registerRecipeDraft(
    db,
    scope,
    { ...makeBinding(2), entryPath: "/replacement", documentPaths: ["/replacement", "/lineup"] },
    makeRecipe(2, ".old"),
  );
  const comparison = await diffRecipeDrafts(
    db,
    source.id,
    { before: 1, after: 2 },
    { mode: "per-revision", before: makeCaptures(source.url), after: makeCaptures(nextUrl) },
  );
  assert.deepEqual(comparison.changedFields, []);
  assert.equal(comparison.before.documents[0].url, source.url);
  assert.equal(comparison.after.documents[0].url, nextUrl);
  await assert.rejects(
    changeRecipeActivation(db, change(0, 1, source.url)),
    /registered source and edition/,
  );
  await changeRecipeActivation(db, change(0, 2, nextUrl));
  assert.equal((await pinActiveRecipe(db, source.id))?.binding.entryPath, "/replacement");

  await db.festivalSource.update({ where: { id: source.id }, data: { url: source.url } });
  await assert.rejects(pinActiveRecipe(db, source.id), /registered source and edition/);
  await changeRecipeActivation(db, change(1, 1, source.url));
  assert.equal((await pinActiveRecipe(db, source.id))?.binding.entryPath, "/edition");
  // The old authorized route is no longer current, but the original receipt is still recoverable.
  assert.equal((await findRecipeActivationReceipt(db, change(0, 2, nextUrl)))?.generation, 1);

  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { recordState: "ARCHIVED" },
  });
  await assert.rejects(
    registerRecipeDraft(db, scope, makeBinding(3), makeRecipe(3, ".old")),
    /registered source and edition/,
  );
  await assert.rejects(pinActiveRecipe(db, source.id), /registered source and edition/);
  await changeRecipeActivation(db, { ...change(2, 1, source.url), target: null });
  await assert.rejects(
    changeRecipeActivation(db, change(3, 1, source.url)),
    /registered source and edition/,
  );
  const history = await replayRecipeDraft(
    db,
    { sourceId: source.id, revision: 1 },
    makeCaptures(source.url),
  );
  assert.deepEqual(history.observations.lineup?.value, ["One"]);
  assert.equal(await pinActiveRecipe(db, source.id), null);
});

test("keeps the submitted activation intent stable through asynchronous authorization", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("stable-intent");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  await registerRecipeDraft(db, scope, makeBinding(2), makeRecipe(2, ".new"));
  const original = {
    sourceId: source.id,
    actorId: scope.actorId,
    expectedGeneration: 0,
    reason: "Approve the first revision",
    target: { revision: 1, captures: lineupCaptures(origin, source.url) },
  };
  const change = structuredClone(original);
  const pending = changeRecipeActivation(db, change);
  change.actorId = user.id;
  change.reason = "Substituted reason";
  change.target.revision = 2;
  change.target.captures[1].body += "<!-- substituted evidence -->";

  assert.equal((await pending).revision, 1);
  const lookup = structuredClone(original);
  const receiptPromise = findRecipeActivationReceipt(db, lookup);
  lookup.target.revision = 2;
  lookup.expectedGeneration = 1;
  const receipt = await receiptPromise;
  assert(receipt);
  assert.equal(receipt.revision, 1);
  assert.equal(receipt.generation, 1);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.equal(audit.actorId, scope.actorId);
  assert.equal(audit.metadata && (audit.metadata as { reason: string }).reason, original.reason);
  assert.deepEqual(
    (audit.afterValue as { documents: unknown }).documents,
    (await replayRecipeDraft(db, { sourceId: source.id, revision: 1 }, original.target.captures))
      .documents,
  );
  assert.equal(await findRecipeActivationReceipt(db, { ...change, actorId: scope.actorId }), null);
});

test("recipe completion fences stale generations and replacement leases after rollback", async () => {
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("lease-fence");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  await registerRecipeDraft(db, scope, makeBinding(2), makeRecipe(2, ".new"));
  const captures = lineupCaptures(origin, source.url);
  const select = (expectedGeneration: number, revision: number) =>
    changeRecipeActivation(db, {
      sourceId: source.id,
      actorId: scope.actorId,
      expectedGeneration,
      reason: "Exercise the selection generation fence",
      target: { revision, captures },
    });
  const now = new Date();
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: now,
      consecutiveFailures: 1,
      lastError: "fetch_error",
      failureStartedAt: now,
    },
  });
  const owner = randomUUID();
  const claim = (owner: string, editionId = scope.editionId) =>
    claimRecipeSourceLease(db, { owner, ttlMs: 60_000, editionId, sourceId: source.id });
  assert.equal(await claim(owner), null, "an inactive recipe does not claim a source");
  await select(0, 1);
  assert.equal(await claim(owner, "another-edition"), null);
  const beforeClaim = await db.festivalSource.findUniqueOrThrow({ where });
  const deniedInsert = db.$extends({
    query: {
      recipeAttemptPin: {
        create() {
          throw new Error("Synthetic attempt-pin insert failure");
        },
      },
    },
  });
  await assert.rejects(
    claimRecipeSourceLease(deniedInsert as unknown as typeof db, {
      owner,
      ttlMs: 60_000,
      editionId: scope.editionId,
      sourceId: source.id,
    }),
    /Synthetic attempt-pin insert failure/,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), beforeClaim);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: source.id } }), 0);

  const artist = await db.artist.create({
    data: {
      name: "Synthetic baseline artist",
      slug: "recipe-baseline-artist",
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      aliases: ["Synthetic original alias"],
      genres: [],
    },
  });
  await db.lineupEntry.create({
    data: { editionId: scope.editionId, artistId: artist.id, billing: "LINEUP", position: 0 },
  });
  const originalIdentity = { name: artist.name, aliases: artist.aliases };
  const changedIdentity = { name: "Synthetic renamed artist", aliases: ["Synthetic new alias"] };
  await db.artist.update({
    where: { id: artist.id },
    data: { aliases: ["😀".repeat(65_536)] },
  });
  await assert.rejects(claim(owner), /catalogue comparison context exceeds its size limit/);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), beforeClaim);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: source.id } }), 0);
  await db.artist.update({ where: { id: artist.id }, data: originalIdentity });
  let checkedClaim = false;
  const instrumented = db.$extends({
    query: {
      async $queryRaw({ args, query }) {
        const rows = await query(args);
        if (String(args.sql).includes('UPDATE "FestivalSource" AS source')) {
          await assert.rejects(
            db.$queryRaw`
              SELECT "sourceId" FROM "ImporterRecipeActivation"
              WHERE "sourceId" = ${source.id} FOR UPDATE NOWAIT
            `,
            /55P03|could not obtain lock/,
          );
          // This commits after the claim's repeatable-read snapshot was established.
          await db.$transaction([
            db.festivalEdition.update({
              where: { id: scope.editionId },
              data: { startDate: new Date("2027-08-01"), endDate: new Date("2027-08-02") },
            }),
            db.artist.update({ where: { id: artist.id }, data: changedIdentity }),
            db.lineupEntry.update({
              where: { editionId_artistId: { editionId: scope.editionId, artistId: artist.id } },
              data: { status: "CANCELLED" },
            }),
          ]);
          checkedClaim = true;
        }
        return rows;
      },
    },
  });
  const started = await claimRecipeSourceLease(instrumented as unknown as typeof db, {
    owner,
    ttlMs: 60_000,
    editionId: scope.editionId,
    sourceId: source.id,
  });
  assert(checkedClaim, "the current selection stayed locked while the lease was written");
  assert(started);
  const { lease: leased, pin: oldPin, catalogueContext } = started;
  assert.deepEqual(catalogueContext, {
    version: 3,
    organizerPublicationId: null,
    editionId: scope.editionId,
    festivalId: source.festivalId,
    year: 2027,
    startDate: null,
    endDate: null,
    status: "TBA",
    completeness: "TBA",
    organizerName: null,
    lineup: [
      {
        artistId: artist.id,
        billing: "LINEUP",
        position: 0,
        status: "ANNOUNCED",
        artist: originalIdentity,
      },
    ],
  });
  assert.equal(await claim(randomUUID()), null, "the native source lease excludes another owner");
  const existing = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(existing.leaseRecipeAttemptId, oldPin.attemptId);
  assert.deepEqual(
    await db.recipeAttemptPin.findUniqueOrThrow({ where: { id: oldPin.attemptId } }),
    {
      id: oldPin.attemptId,
      sourceId: source.id,
      revision: 1,
      generation: 1,
      claimedAt: leased.updatedAt,
      catalogueContext,
    },
  );
  assert.equal(
    await renewSourceLease(db, leased, 120_000),
    false,
    "legacy renewals cannot extend recipe leases",
  );
  const baselineExpiry = existing.leaseExpiresAt!;
  assert.equal(await renewSourceLease(db, leased, 120_000, oldPin), true);
  const extended = await db.festivalSource.findUniqueOrThrow({ where });
  assert(extended.leaseExpiresAt! > baselineExpiry);
  assert.deepEqual({ ...extended, leaseExpiresAt: baselineExpiry }, existing);
  await select(1, 2);
  await select(2, 1);
  const currentPin = await pinActiveRecipe(db, source.id);
  assert(currentPin);
  const refreshedOldPin = { ...currentPin, attemptId: oldPin.attemptId };
  assert.equal(currentPin.revision, oldPin.revision);
  assert.equal(currentPin.generation, oldPin.generation + 2);
  const transitioned = await db.festivalSource.findUniqueOrThrow({ where });
  assert(transitioned.legacyReviewAfter! >= extended.legacyReviewAfter!);
  assert.deepEqual({ ...transitioned, legacyReviewAfter: extended.legacyReviewAfter }, extended);

  assert.equal(await renewSourceLease(db, leased, 180_000, oldPin), false);
  assert.equal(await renewSourceLease(db, leased, 180_000, refreshedOldPin), false);

  const attempt = { ...leased, now: new Date() };
  assert.equal(await completeSourceLease(db, { ...attempt, outcome: "success" }), false);
  assert.equal(
    await completeRecipeSourceLease(db, { ...attempt, outcome: "success" }, refreshedOldPin),
    false,
    "a worker cannot refresh its generation without acquiring a new lease",
  );
  for (const outcome of ["success", "fetch_error"] as const) {
    assert.equal(await completeRecipeSourceLease(db, { ...attempt, outcome }, oldPin), false);
  }
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), transitioned);

  const replacementOwner = randomUUID();
  await db.festivalSource.update({ where, data: { leaseExpiresAt: new Date(0) } });
  // The legacy manual route must not inherit or replace an active recipe pin.
  assert.deepEqual(
    await claimDueSources(db, {
      owner: randomUUID(),
      now: new Date(),
      ttlMs: 60_000,
      limit: 1,
      manualSource: { editionId: scope.editionId, sourceId: source.id },
    }),
    [],
  );
  const resumed = await claim(replacementOwner);
  assert(resumed);
  const { attemptId: newAttemptId, ...newSelection } = resumed.pin;
  assert.notEqual(newAttemptId, oldPin.attemptId);
  assert.deepEqual(newSelection, currentPin);
  const reclaimed = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(
    await completeRecipeSourceLease(db, { ...attempt, outcome: "success" }, refreshedOldPin),
    false,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), reclaimed);
  assert.equal(await renewSourceLease(db, leased, 180_000, oldPin), false);
  assert.equal(await renewSourceLease(db, resumed.lease, 180_000, refreshedOldPin), false);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), reclaimed);
  const finish = { ...resumed.lease, now: new Date(), outcome: "success" as const };
  assert.equal(
    await completeRecipeSourceLease(db, finish, { ...resumed.pin, sourceId: "foreign" }),
    false,
  );
  assert.equal(await completeRecipeSourceLease(db, finish, { ...resumed.pin, revision: 2 }), false);
  assert.equal(await completeRecipeSourceLease(db, finish, refreshedOldPin), false);
  await db.$transaction(async (tx) => {
    assert.equal(await completeRecipeSourceLease(tx, finish, resumed.pin), true);
    // Keep the selection locked until dependent effects have committed.
    await assert.rejects(
      db.$queryRaw`
        SELECT "sourceId" FROM "ImporterRecipeActivation"
        WHERE "sourceId" = ${source.id} FOR UPDATE NOWAIT
      `,
      /55P03|could not obtain lock/,
    );
  });
  const finished = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(finished.leaseOwner, null);
  assert.equal(finished.leaseRecipeRevision, null);
  assert.equal(finished.leaseRecipeGeneration, null);
  assert.equal(finished.leaseRecipeAttemptId, null);
  assert.equal(await completeRecipeSourceLease(db, finish, resumed.pin), false);
  assert.equal(
    await claim(randomUUID()),
    null,
    "a healthy source cannot bypass its existing cadence",
  );
  assert.equal(finished.lastError, null);
  assert.equal(finished.consecutiveFailures, 0);
  assert.equal(finished.nextRunAt?.getTime(), finish.now.getTime() + 86_400_000);

  await db.festivalSource.update({ where, data: { url: origin + "/replacement" } });
  const history = await db.recipeAttemptPin.findMany({
    where: { sourceId: source.id },
    orderBy: { generation: "asc" },
    include: { draft: { select: { editionId: true, binding: true } } },
  });
  assert.deepEqual(
    history.map(({ id, generation }) => [id, generation]),
    [
      [oldPin.attemptId, 1],
      [newAttemptId, 3],
    ],
  );
  assert.deepEqual(history[0]?.catalogueContext, catalogueContext);
  assert.deepEqual(history[1]?.catalogueContext, {
    ...catalogueContext,
    startDate: "2027-08-01",
    endDate: "2027-08-02",
    lineup: [
      {
        artistId: artist.id,
        billing: "LINEUP",
        position: 0,
        status: "CANCELLED",
        artist: changedIdentity,
      },
    ],
  });
  assert.equal(history[0]?.draft.editionId, scope.editionId);
  assert.deepEqual(history[0]?.draft.binding, makeBinding(1));
  assert.deepEqual(history[1]?.draft.binding, makeBinding(1));
  await assert.rejects(
    db.recipeAttemptPin.delete({ where: { id: oldPin.attemptId } }),
    /immutable/,
  );
});

test("activation still needs full replay evidence for a recipe with optional diagnostics", async () => {
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("diagnostics");
  const input = makeRecipe(1, ".old");
  const recipe = {
    ...input,
    steps: input.steps.map((step, index) => (index === 1 ? { ...step, required: false } : step)),
  };
  await registerRecipeDraft(db, scope, makeBinding(1), recipe);
  const captures = lineupCaptures(origin, source.url);
  const change = {
    ...scope,
    expectedGeneration: 0,
    reason: "Validate strict recipe activation",
    target: { revision: 1, captures: captures.slice(0, 1) },
  };
  await assert.rejects(changeRecipeActivation(db, change), /Unexpected captured document count/);
  assert.equal(await db.importerRecipeActivation.count({ where: { sourceId: source.id } }), 0);
  assert.equal(
    await db.adminAuditEntry.count({
      where: { resourceKey: source.id, action: "importer.recipe.selection.changed" },
    }),
    0,
  );
  const selected = await changeRecipeActivation(db, {
    ...change,
    target: { revision: 1, captures },
  });
  assert.equal(selected.generation, 1);
});

test("protected capture replay restores exact inputs, including discovery, with a read-only DB", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("capture-restore");
  const binding = { ...makeBinding(1), documentPaths: ["/edition", "/lineup", "/organizer"] };
  const draft = makeRecipe(1, ".old");
  const recipe = {
    ...draft,
    steps: [
      ...draft.steps,
      {
        id: "organizer",
        access: { kind: "link", from: "lineup", selector: "#organizer", targetPath: "/organizer" },
        format: "json",
        edition: { kind: "json", path: ["year"] },
        fields: { organizerName: { kind: "json", path: ["name"] } },
      },
    ],
  };
  await registerRecipeDraft(db, scope, binding, recipe);
  const inputs = lineupCaptures(origin, source.url);
  inputs[1].body = '\uFEFF<h1 id="year">2027</h1><p class="old">Fixture &amp; 🎵</p><!-- \0 -->';
  inputs[1].body += '<a id="organizer" href="/organizer">Organizer API</a>';
  const documents = [
    ...inputs,
    {
      url: origin + "/organizer",
      format: "json" as const,
      observedAt: inputs[1].observedAt,
      body: '{"year":2027,"name":"Fixture Organizer"}',
    },
  ];
  const now = "2026-12-01T10:02:00.000Z";
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const key = { sourceId: source.id, revision: 1, actorId: scope.actorId };

  await assert.rejects(
    storeRecipeCaptures(db, { ...key, actorId: user.id }, documents, { now, expiresAt }),
    /requires an administrator/,
  );
  for (const clock of [
    { now: inputs[0].observedAt, expiresAt },
    { now, expiresAt: now },
    { now, expiresAt: "2026-12-08T10:00:00.001Z" },
  ]) {
    await assert.rejects(storeRecipeCaptures(db, key, documents, clock), /expiry|retention window/);
  }
  assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);

  const run = await storeRecipeCaptures(db, key, documents, { now, expiresAt });
  const reader = { id: run.id, actorId: scope.actorId };
  await assert.rejects(
    replayStoredRecipeCaptures(db, { ...reader, actorId: user.id }, now),
    /requires an administrator/,
  );

  const sealed = sealRecipeCaptures(binding, recipe, documents, expiresAt);
  assert.equal(run.manifestSha256, sealed.sha256);
  const expected = replaySealedRecipe(
    binding,
    recipe,
    sealed.sha256,
    sealed.manifest,
    documents,
    now,
  );
  assert.equal(expected.status, "replayed");
  if (expected.status === "replayed") {
    assert.deepEqual(expected.preview.observations.lineup?.value, ["Fixture & 🎵"]);
    assert.deepEqual(expected.preview.observations.lineup?.items, [
      { value: "Fixture & 🎵", matchIndex: 0 },
    ]);
    assert.equal(expected.preview.observations.lineup?.editionProof.observedYear, 2027);
    assert.equal(expected.preview.observations.lineup?.editionProof.scope, "document");
    assert.equal(expected.preview.observations.organizerName?.value, "Fixture Organizer");
    assert.equal(expected.preview.observations.organizerName?.evidence.url, documents[2].url);
    assert.deepEqual(
      expected.preview.steps.map(({ outcome }) => outcome),
      Array(3).fill("collected"),
    );
  }
  await db.festivalSource.update({ where: { id: source.id }, data: { url: origin + "/changed" } });
  await assert.rejects(
    storeRecipeCaptures(db, key, documents, { now, expiresAt }),
    /registered source/,
  );
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Offline replay cannot use fetch");
  };
  try {
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      assert.deepEqual(await replayStoredRecipeCaptures(tx, reader, now), expected);
      assert.deepEqual(
        await replayStoredRecipeCaptures(tx, reader, "2026-12-01T11:00:00.000Z"),
        expected,
      );
    });
  } finally {
    globalThis.fetch = fetchBefore;
  }

  await assert.rejects(
    db.importerRecipeCaptureRun.update({ where: { id: run.id }, data: { expiresAt: new Date() } }),
    /cannot be changed/,
  );
  assert.equal((await purgeExpiredRecipeCaptureBodies(db, reader, now)).count, 0);
  assert.deepEqual(await replayStoredRecipeCaptures(db, reader, expiresAt), {
    status: "unavailable",
    reason: "expired",
  });
  assert.equal((await purgeExpiredRecipeCaptureBodies(db, reader, expiresAt)).count, 3);
  assert.equal((await purgeExpiredRecipeCaptureBodies(db, reader, expiresAt)).count, 0);
  assert.equal(
    (await db.importerRecipeCaptureRun.findUniqueOrThrow({ where: { id: run.id } })).manifestSha256,
    sealed.sha256,
  );
  assert.deepEqual(await replayStoredRecipeCaptures(db, reader, expiresAt), {
    status: "unavailable",
    reason: "expired",
  });
});

test("attempt captures belong to one live claim and remain readable after rollback", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("attempt-capture");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const inputs = lineupCaptures(origin, source.url);
  const select = (expectedGeneration: number, active: boolean) =>
    changeRecipeActivation(db, {
      sourceId: source.id,
      actorId: scope.actorId,
      expectedGeneration,
      reason: "Exercise capture attribution",
      target: active ? { revision: 1, captures: inputs } : null,
    });
  await select(0, true);
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  const claim = () => claimRecipeSourceLease(db, { ...scope, owner: randomUUID(), ttlMs: 60_000 });
  const artist = await db.artist.create({
    data: {
      name: "Synthetic Artist",
      slug: "recipe-capture-artist",
      aliases: ["One", "Shared"],
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      genres: [],
    },
  });
  const other = await db.artist.create({
    data: {
      name: "Shared",
      slug: "recipe-capture-other",
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      genres: [],
    },
  });
  await db.lineupEntry.createMany({
    data: [artist, other].map(({ id }, position) => ({
      editionId: scope.editionId,
      artistId: id,
      billing: "LINEUP",
      position,
    })),
  });
  const started = await claim();
  assert(started);
  const attempt = {
    id: started.pin.attemptId,
    owner: started.lease.owner,
    updatedAt: started.lease.updatedAt,
  };
  const now = attempt.updatedAt.toISOString();
  const expiresAt = new Date(attempt.updatedAt.getTime() + 60_000).toISOString();
  const acquired = inputs.map((input) => ({
    ...input,
    observedAt: now,
    body: input.url.endsWith("/lineup")
      ? input.body + '<p class="old">Shared</p><p class="old">Unknown</p>'
      : input.body,
  }));
  const key = { sourceId: source.id, revision: 1, actorId: scope.actorId };
  const before = await db.festivalSource.findUniqueOrThrow({ where });
  await assert.rejects(
    storeRecipeCaptures(db, { ...key, actorId: user.id }, acquired, { now, expiresAt }, attempt),
    /requires an administrator/,
  );
  for (const supplied of [
    { ...attempt, id: randomUUID() },
    { ...attempt, owner: randomUUID() },
    { ...attempt, updatedAt: new Date(0) },
  ]) {
    await assert.rejects(
      storeRecipeCaptures(db, key, acquired, { now, expiresAt }, supplied),
      /no longer active/,
    );
  }
  const preClaimObservedAt = new Date(attempt.updatedAt.getTime() - 1).toISOString();
  const beforeClaim = inputs.map((input) => ({ ...input, observedAt: preClaimObservedAt }));
  await assert.rejects(
    storeRecipeCaptures(db, key, beforeClaim, { now, expiresAt }, attempt),
    /predate the recipe claim/,
  );
  assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 0);
  const run = await storeRecipeCaptures(db, key, acquired, { now, expiresAt }, attempt);
  const stored = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: run.id },
    include: { pin: true },
  });
  assert.equal(stored.pin?.id, attempt.id);
  assert.equal(stored.pin?.generation, 1);
  const review = () => inspectRecipeReviewInput(db, { id: run.id, actorId: scope.actorId });
  await assert.rejects(
    inspectRecipeReviewInput(db, { id: run.id, actorId: user.id }),
    /administrator/,
  );
  const reviewInput = await review();
  assert.equal(reviewInput.status, "apparentMatch");
  assert.equal(reviewInput.attempt?.id, attempt.id);
  assert.equal(reviewInput.manifestSha256, run.manifestSha256);
  const reviewKey = { id: run.id, actorId: scope.actorId };
  const serializable = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };
  const staging = () => db.$transaction((tx) => lockRecipeReviewInput(tx, reviewKey), serializable);
  await assert.rejects(
    db.$transaction((tx) => lockRecipeReviewInput(tx, reviewKey)),
    /serializable/,
  );
  await assert.rejects(
    db.$transaction(
      (tx) => lockRecipeReviewInput(tx, { ...reviewKey, actorId: user.id }),
      serializable,
    ),
    /administrator/,
  );
  const stagedInput = await staging();
  assert.equal(stagedInput.status, "stagingMatch");
  assert.equal(stagedInput.attempt?.id, attempt.id);
  assert.equal(stagedInput.manifestSha256, run.manifestSha256);
  // A read-only preview can still see the committed generation while rollback holds its selection lock.
  const rollbackHeld = Promise.withResolvers<void>();
  const finishRollback = Promise.withResolvers<void>();
  const pendingRollback = db.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "sourceId" FROM "ImporterRecipeActivation" WHERE "sourceId" = ${source.id} FOR UPDATE
    `;
    rollbackHeld.resolve();
    await finishRollback.promise;
  });
  try {
    await Promise.race([rollbackHeld.promise, pendingRollback]);
    assert.equal((await review()).status, "apparentMatch");
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;
        return lockRecipeReviewInput(tx, reviewKey);
      }, serializable),
      /Code: `55P03`/,
    );
  } finally {
    finishRollback.resolve();
    await pendingRollback;
  }
  const editionWhere = { id: scope.editionId };
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "PARTIAL" } });
  assert.deepEqual(await review(), { status: "blocked", reason: "catalogueChanged" });
  assert.deepEqual(await staging(), { status: "blocked", reason: "catalogueChanged" });
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "TBA" } });
  assert.equal((await review()).status, "apparentMatch");
  await db.festivalSource.update({
    where,
    data: {
      parserKey: "revised-fixture-parser",
      updatedAt: new Date(before.updatedAt.getTime() + 1),
    },
  });
  assert.deepEqual(await review(), { status: "blocked", reason: "attemptNotCurrent" });
  await db.festivalSource.update({
    where,
    data: { parserKey: before.parserKey, updatedAt: before.updatedAt },
  });
  assert.equal((await review()).status, "apparentMatch");
  await db.festivalSource.update({ where, data: { url: origin + "/moved-edition" } });
  assert.deepEqual(await review(), { status: "blocked", reason: "attemptNotCurrent" });
  await db.festivalSource.update({ where, data: { url: source.url, updatedAt: before.updatedAt } });
  await db.festivalSource.update({
    where,
    data: { leaseExpiresAt: new Date(0), updatedAt: before.updatedAt },
  });
  assert.deepEqual(await review(), { status: "blocked", reason: "attemptNotCurrent" });
  await db.festivalSource.update({
    where,
    data: { leaseExpiresAt: before.leaseExpiresAt, updatedAt: before.updatedAt },
  });
  await assert.rejects(
    storeRecipeCaptures(db, key, acquired, { now, expiresAt }, attempt),
    /Unique constraint/,
  );
  const stageInput = { captureId: run.id, actorId: scope.actorId, sourceCommit: "a".repeat(40) };
  const festivalSlug = before.festivalSlug;
  const legacyState = async () => ({
    attempts: await ingestionQueries.latestResult(db, festivalSlug, source.url),
    lastCheck: await ingestionQueries.lastSuccessfulCheck(db, festivalSlug, source.url),
    agentIssues: await listAgentIssues(db),
    reviewQueue: (await readReviewQueue(db)).entries,
    sourceStates: await db.ingestionSourceState.count(),
    queued: await db.operationalState.count(),
    publications: await db.catalogPublication.count(),
    notifications: await db.ingestionNotificationOutbox.count(),
  });
  const legacyBefore = await legacyState();
  await assert.rejects(stageRecipeReview(db, { ...stageInput, actorId: user.id }), /administrator/);
  const staged = await stageRecipeReview(db, stageInput);
  assert(staged.status === "staged");
  assert.deepEqual(await stageRecipeReview(db, stageInput), staged);
  assert.deepEqual(await legacyState(), legacyBefore);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), before);
  const candidateWhere = { id: staged.candidateId };
  const stagedCandidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: candidateWhere,
    include: { attempt: true, evidence: true, diffs: true },
  });
  assert.equal(stagedCandidate.attempt.recipeCaptureId, run.id);
  assert.equal(stagedCandidate.attempt.httpStatus, null);
  assert.equal(stagedCandidate.reviewState, "PENDING");
  assert.equal(stagedCandidate.reviewActor, null);
  assert.equal(stagedCandidate.publishable, false);
  assert.deepEqual(stagedCandidate.normalized, {});
  assert.deepEqual(stagedCandidate.evidence, []);
  assert.deepEqual(stagedCandidate.diffs, []);
  const stageAudits = await db.adminAuditEntry.findMany({
    where: { action: "ingestion.recipe.stage", target: staged.candidateId },
  });
  assert.equal(stageAudits.length, 1);
  assert.deepEqual(stageAudits[0].metadata, {
    captureId: run.id,
    attemptPinId: attempt.id,
    manifestSha256: run.manifestSha256,
  });
  await select(1, false);
  await select(2, true);
  assert.deepEqual(await review(), { status: "blocked", reason: "attemptNotCurrent" });
  assert.deepEqual(await staging(), { status: "blocked", reason: "attemptNotCurrent" });
  assert.deepEqual(await stageRecipeReview(db, stageInput), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  assert.deepEqual(
    await db.ingestionCandidate.findUniqueOrThrow({
      where: candidateWhere,
      include: { attempt: true, evidence: true, diffs: true },
    }),
    stagedCandidate,
  );
  // Even an inconsistent legacy publishable flag does not admit a recipe candidate.
  await db.ingestionCandidate.update({
    where: candidateWhere,
    data: { reviewState: "APPROVED", publishable: true },
  });
  try {
    await assert.rejects(
      publishIngestionResult(db, {
        attemptId: stagedCandidate.attemptId,
        sourceCommit: stageInput.sourceCommit,
        result: {
          schemaVersion: 1,
          festivalSlug,
          sourceUrl: source.url,
          fetchedAt: now,
          publishable: true,
          reviewReasons: [],
          changes: [],
          candidate: {
            schemaVersion: 1,
            festivalSlug,
            sourceUrl: source.url,
            fetchedAt: now,
            observedEditionYears: [2027],
            evidence: [],
            warnings: [],
          },
        },
      }),
      /Publishable ingestion candidate was not persisted/,
    );
  } finally {
    await db.ingestionCandidate.update({
      where: candidateWhere,
      data: { reviewState: "PENDING", publishable: false },
    });
  }
  await assert.rejects(
    storeRecipeCaptures(db, key, acquired, { now, expiresAt }, attempt),
    /no longer active/,
  );
  assert.equal(await releaseOwnedSourceLease(db, started.lease), true);
  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { status: "CONFIRMED", completeness: "PARTIAL" },
  });
  await db.artist.update({ where: { id: artist.id }, data: { aliases: [] } });
  const replacement = await claim();
  assert(replacement);
  assert.notDeepEqual(replacement.catalogueContext, started.catalogueContext);
  await assert.rejects(
    storeRecipeCaptures(
      db,
      key,
      acquired,
      { now, expiresAt },
      {
        id: attempt.id,
        owner: replacement.lease.owner,
        updatedAt: replacement.lease.updatedAt,
      },
    ),
    /no longer active/,
  );
  const replacementTime = replacement.lease.updatedAt.toISOString();
  await db.$executeRaw`
    UPDATE "FestivalSource" SET "leaseExpiresAt" = clock_timestamp() AT TIME ZONE 'UTC' - interval '1 second'
    WHERE id = ${source.id}
  `;
  await assert.rejects(
    storeRecipeCaptures(
      db,
      key,
      acquired.map((input) => ({ ...input, observedAt: replacementTime })),
      { now: replacementTime, expiresAt },
      {
        id: replacement.pin.attemptId,
        owner: replacement.lease.owner,
        updatedAt: replacement.lease.updatedAt,
      },
    ),
    /no longer active/,
  );
  await db.festivalSource.update({ where, data: { url: origin + "/new-edition" } });
  await assert.rejects(
    replayStoredRecipeCaptures(db, { id: run.id, actorId: user.id }, now),
    /requires an administrator/,
  );
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const replay = await replayStoredRecipeCaptures(
      tx,
      { id: run.id, actorId: scope.actorId },
      now,
    );
    assert.equal(replay.status, "replayed");
    assert(replay.status === "replayed" && "attempt" in replay);
    assert.deepEqual(replay.attempt, {
      id: attempt.id,
      sourceId: source.id,
      editionId: scope.editionId,
      revision: 1,
      generation: 1,
      claimedAt: attempt.updatedAt.toISOString(),
      catalogueContext: started.catalogueContext,
      comparison: {
        version: 1,
        lineup: {
          status: "compared",
          names: [
            { name: "One", status: "uniqueInRoster", artistId: artist.id },
            { name: "Shared", status: "ambiguousInRoster" },
            { name: "Unknown", status: "notInRoster" },
          ],
        },
        organizerName: { status: "notObserved" },
      },
    });
  });
  assert.equal(await db.importerRecipeCaptureRun.count({ where: { sourceId: source.id } }), 1);

  // Check legacy baselines as stored, without filling in identity from live rows.
  const bodies = await db.importerRecipeCaptureBody.findMany({
    where: { runId: run.id },
    select: { position: true, body: true },
  });
  const { organizerPublicationId: _publicationId, ...previousContext } = started.catalogueContext;
  const legacyContext = {
    ...previousContext,
    version: 1,
    lineup: started.catalogueContext.lineup.map(({ artistId, billing, position, status }) => ({
      artistId,
      billing,
      position,
      status,
    })),
  };
  for (const { context, valid } of [
    { context: undefined, valid: true },
    { context: legacyContext, valid: true },
    { context: { ...previousContext, version: 2 }, valid: true },
    { context: { ...started.catalogueContext, version: 4 }, valid: false },
    { context: { ...started.catalogueContext, editionId: randomUUID() }, valid: false },
    { context: { ...started.catalogueContext, year: 2030 }, valid: false },
  ]) {
    const historicalPin = await db.recipeAttemptPin.create({
      data: {
        id: randomUUID(),
        sourceId: source.id,
        revision: 1,
        generation: 1,
        claimedAt: attempt.updatedAt,
        catalogueContext: context,
      },
    });
    assert(stored.manifest !== null);
    const restoredRun = await db.importerRecipeCaptureRun.create({
      data: {
        sourceId: key.sourceId,
        revision: key.revision,
        recordedBy: key.actorId,
        pinId: historicalPin.id,
        recordedAt: stored.recordedAt,
        expiresAt: stored.expiresAt,
        manifest: stored.manifest,
        manifestSha256: stored.manifestSha256,
        bodies: { create: bodies },
      },
    });
    const replay = await replayStoredRecipeCaptures(
      db,
      { id: restoredRun.id, actorId: key.actorId },
      now,
    );
    if (!valid) {
      assert.deepEqual(replay, { status: "invalid" });
    } else {
      assert(replay.status === "replayed");
      assert.equal(replay.attempt?.id, historicalPin.id);
      assert.deepEqual(replay.attempt?.catalogueContext, context ?? null);
      assert.equal(
        replay.attempt?.comparison?.lineup.status ?? null,
        !context ? null : context.version === 1 ? "baselineUnavailable" : "compared",
      );
    }
    assert.equal(
      (
        await purgeExpiredRecipeCaptureBodies(
          db,
          { id: restoredRun.id, actorId: key.actorId },
          expiresAt,
        )
      ).count,
      bodies.length,
    );
  }
  assert.equal(
    (await purgeExpiredRecipeCaptureBodies(db, { ...key, id: run.id }, expiresAt)).count,
    2,
  );
  assert.equal(
    (await db.importerRecipeCaptureRun.findUniqueOrThrow({ where: { id: run.id } })).pinId,
    attempt.id,
  );
});

test("capture storage commits the exact validated bodies across the quota query", async () => {
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("capture-race");
  const binding = makeBinding(1);
  const recipe = makeRecipe(1, ".old");
  await registerRecipeDraft(db, scope, binding, recipe);
  const inputs = lineupCaptures(origin, source.url);
  const original = structuredClone(inputs);
  const now = "2026-12-01T10:02:00.000Z";
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const expected = sealRecipeCaptures(binding, recipe, original, expiresAt);
  let quotaReads = 0;
  const instrumented = db.$extends({
    query: {
      async $queryRaw({ args, query }) {
        const usage = await query(args);
        quotaReads++;
        // Models an upstream buffer owner replacing its inputs during the DB round trip.
        inputs[1].body = "x".repeat(64 * 1024);
        return usage;
      },
    },
  });
  const run = await storeRecipeCaptures(
    instrumented as unknown as typeof db,
    { sourceId: source.id, revision: 1, actorId: scope.actorId },
    inputs,
    { now, expiresAt },
  );
  assert.equal(quotaReads, 1);
  assert.notEqual(inputs[1].body, original[1].body);
  assert.equal(run.manifestSha256, expected.sha256);
  const body = await db.importerRecipeCaptureBody.findUniqueOrThrow({
    where: { runId_position: { runId: run.id, position: 1 } },
  });
  assert.equal(Buffer.from(body.body).toString("utf8"), original[1].body);
  const key = { id: run.id, actorId: scope.actorId };
  const replay = await replayStoredRecipeCaptures(db, key, now);
  assert.equal(replay.status, "replayed");
  if (replay.status === "replayed") {
    assert.deepEqual(replay.preview.observations.lineup?.value, ["One"]);
  }
  await purgeExpiredRecipeCaptureBodies(db, key, expiresAt);
});

test("capture replay separates missing bytes from invalid UTF-8 before parsing", async () => {
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("capture-damage");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const now = "2026-12-01T10:02:00.000Z";
  const run = await storeRecipeCaptures(
    db,
    { sourceId: source.id, revision: 1, actorId: scope.actorId },
    lineupCaptures(origin, source.url),
    { now, expiresAt: "2026-12-02T10:00:00.000Z" },
  );
  const reader = { id: run.id, actorId: scope.actorId };
  const locator = { runId: run.id, position: 0 };
  await assert.rejects(
    db.importerRecipeCaptureBody.update({
      where: { runId_position: locator },
      data: { body: Buffer.from([255]) },
    }),
    /cannot be changed/,
  );
  await db.importerRecipeCaptureBody.delete({ where: { runId_position: locator } });
  assert.deepEqual(await replayStoredRecipeCaptures(db, reader, now), {
    status: "unavailable",
    reason: "missingDocument",
  });
  // Simulate a damaged restore in the disposable DB, not an ordinary storage path.
  await db.importerRecipeCaptureBody.create({ data: { ...locator, body: Buffer.from([255]) } });
  assert.deepEqual(await replayStoredRecipeCaptures(db, reader, now), { status: "invalid" });
  await purgeExpiredRecipeCaptureBodies(db, reader, "2026-12-02T10:00:00.000Z");
});

test("the shared capture quota counts expired bytes and fences concurrent writes until purge", async (t) => {
  await isolateDueSources(t);
  const first = await createFixture("quota-first");
  const second = await createFixture("quota-second");
  const scopeFilter = { sourceId: { in: [first.source.id, second.source.id] } };
  t.after(async () => {
    // A failed assertion must not exhaust the shared budget for later tests.
    await db.festivalSource.updateMany({
      where: { id: scopeFilter.sourceId },
      data: { enabled: false },
    });
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: scopeFilter } });
  });
  for (const fixture of [first, second]) {
    await registerRecipeDraft(
      db,
      fixture.scope,
      fixture.makeBinding(1),
      fixture.makeRecipe(1, ".old"),
    );
    await db.festivalSource.update({
      where: { id: fixture.source.id },
      data: {
        enabled: true,
        parserKey: "manual_review",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
        nextRunAt: new Date(fixture === first ? 0 : 1_000),
      },
    });
    await changeRecipeActivation(db, {
      ...fixture.scope,
      expectedGeneration: 0,
      reason: "Check quota deferral of two due sources",
      target: { revision: 1, captures: lineupCaptures(fixture.origin, fixture.source.url) },
    });
  }
  const key = (fixture: typeof first) => ({ ...fixture.scope, revision: 1 });
  const large = (fixture: typeof first) =>
    lineupCaptures(fixture.origin, fixture.source.url).map((capture) => ({
      ...capture,
      body: "é".repeat(256 * 1024),
    }));
  const now = "2026-12-01T10:02:00.000Z";
  const expiresAt = "2026-12-02T10:00:00.000Z";
  const clock = { now, expiresAt };
  const fullRun = large(first);
  const halfRun = fullRun.slice(0, 1);
  const fullRunCount = 256 - 1;
  // Fill the 256 MiB budget except for one 512 KiB body. Duplicate the validated
  // historical payload in PostgreSQL so the fixture does not send 253 MiB over the client.
  assert.equal(await db.importerRecipeCaptureBody.count(), 0);
  const initial = await storeRecipeCaptures(db, key(first), fullRun, clock);
  const other = await storeRecipeCaptures(db, key(second), large(second), clock);
  // Neither source is individually full. Compete for the last shared slot.
  const duplicate = (id: string, count: number) => db.$executeRaw`
    WITH runs AS (
      INSERT INTO "ImporterRecipeCaptureRun"
        (id, "sourceId", revision, "recordedBy", "recordedAt", "expiresAt", manifest, "manifestSha256")
      SELECT gen_random_uuid()::text, "sourceId", revision, "recordedBy", "recordedAt",
        "expiresAt", manifest, "manifestSha256"
      FROM "ImporterRecipeCaptureRun"
      CROSS JOIN generate_series(1, ${count}::integer)
      WHERE id = ${id}
      RETURNING id
    )
    INSERT INTO "ImporterRecipeCaptureBody" ("runId", position, body)
    SELECT runs.id, payload.position, payload.body
    FROM runs CROSS JOIN "ImporterRecipeCaptureBody" payload
    WHERE payload."runId" = ${id}
  `;
  const copies = (await duplicate(initial.id, 127)) + (await duplicate(other.id, 126));
  assert.equal(copies, (fullRunCount - 2) * 2);
  // An ordinary write still succeeds when existing usage has crossed the prior cap.
  await storeRecipeCaptures(db, key(first), halfRun, clock);

  // Both writers must read the available slot before either can insert. A sequential
  // quota rejection would not exercise the serializable write fence.
  const gate = Promise.withResolvers<void>();
  let quotaReads = 0;
  const instrumented = db.$extends({
    query: {
      async $queryRaw({ args, query }) {
        const usage = await query(args);
        if (++quotaReads === 2) gate.resolve();
        await gate.promise;
        return usage;
      },
    },
  }) as unknown as typeof db;
  const attempts = await Promise.allSettled([
    storeRecipeCaptures(instrumented, key(first), halfRun, clock).finally(() => gate.resolve()),
    storeRecipeCaptures(instrumented, key(second), large(second).slice(0, 1), clock).finally(() =>
      gate.resolve(),
    ),
  ]);
  assert.equal(quotaReads, 2);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  for (const result of attempts) {
    if (result.status !== "rejected") continue;
    // Prisma may expose a database abort as P2034 or as the adapter's error at commit.
    if (result.reason?.code !== "P2034") {
      assert.match(
        String(result.reason),
        /\b(?:TransactionWriteConflict|write conflict|serializ(?:e|ation))\b/i,
      );
    }
  }
  const newInput = { ...large(second)[0], observedAt: expiresAt };
  const later = { now: expiresAt, expiresAt: "2026-12-03T10:00:00.000Z" };
  const fullRunRecords = fullRunCount + 2;
  assert.equal(await db.importerRecipeCaptureRun.count({ where: scopeFilter }), fullRunRecords);
  await assert.rejects(
    storeRecipeCaptures(db, key(second), [{ ...newInput, body: "" }], later),
    /capture storage quota/i,
  );
  assert.equal(await db.importerRecipeCaptureRun.count({ where: scopeFilter }), fullRunRecords);

  const next = () =>
    claimNextDueSource(db, { owner: randomUUID(), now: new Date(), ttlMs: 120_000 });
  const oldest = await next();
  assert(oldest?.kind === "recipe" && oldest.lease.id === first.source.id);
  const docs = lineupCaptures(first.origin, first.source.url);
  const deferred = await executeDueRecipe(
    db,
    oldest,
    { trigger: "SCHEDULE", sourceCommit: "a".repeat(40) },
    () => async (url) => {
      const doc = docs.find((doc) => doc.url === url);
      assert(doc);
      return new Response(Buffer.from(doc.body));
    },
  );
  assert.deepEqual(deferred, { status: "deferred", reason: "captureQuota" });
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: first.source.id } });
  assert.equal(source.leaseOwner, null);
  assert(source.nextRunAt && source.nextRunAt > new Date());
  assert.equal(await readRecipeImportEvent(db, oldest.pin.attemptId), null);
  const following = await next();
  assert(following?.kind === "recipe" && following.lease.id === second.source.id);
  assert.equal(await releaseOwnedSourceLease(db, following.lease), true);

  const reader = { id: initial.id, actorId: first.scope.actorId };
  assert.equal((await purgeExpiredRecipeCaptureBodies(db, reader, expiresAt)).count, 2);
  assert.equal(await db.importerRecipeCaptureRun.count({ where: scopeFilter }), fullRunRecords);
  await storeRecipeCaptures(db, key(second), [newInput], later);
  assert.equal(await db.importerRecipeCaptureRun.count({ where: scopeFilter }), fullRunRecords + 1);
  const cleanup = await purgeExpiredRecipeCaptureBatch(
    db,
    { actorId: first.scope.actorId },
    later.expiresAt,
  );
  assert.equal(cleanup.count, 32);
});

test("batch purge is administrator-only, bounded, and preserves live and historical run records", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("capture-batch");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const key = { sourceId: source.id, revision: 1, actorId: scope.actorId };
  const actor = { actorId: scope.actorId };
  const inputs = lineupCaptures(origin, source.url);
  const now = "2026-12-01T10:02:00.000Z";
  const cutoff = "2026-12-03T10:00:00.000Z";
  const older = await storeRecipeCaptures(db, key, inputs, {
    now,
    expiresAt: "2026-12-02T10:00:00.000Z",
  });
  const due = await storeRecipeCaptures(db, key, inputs, { now, expiresAt: cutoff });
  const live = await storeRecipeCaptures(db, key, inputs, {
    now,
    expiresAt: "2026-12-03T10:00:00.001Z",
  });
  await assert.rejects(
    purgeExpiredRecipeCaptureBatch(db, { actorId: user.id }, cutoff, 1),
    /requires an administrator/,
  );
  for (const limit of [0, -1, 1.5, 33, Infinity]) {
    await assert.rejects(purgeExpiredRecipeCaptureBatch(db, actor, cutoff, limit), /batch limit/);
  }

  const bodies = (runId: string) => db.importerRecipeCaptureBody.count({ where: { runId } });
  assert.equal(await bodies(older.id), 2);
  assert.equal((await purgeExpiredRecipeCaptureBatch(db, actor, cutoff, 1)).count, 1);
  assert.equal(await bodies(older.id), 1);
  assert.equal(await bodies(due.id), 2);

  // Hold the oldest eligible row on a separate connection. The batch must still make progress.
  await db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`
      SELECT "position" FROM "ImporterRecipeCaptureBody" WHERE "runId" = ${older.id} FOR UPDATE
    `;
    assert.deepEqual(locked, [{ position: 1 }]);
    assert.equal((await purgeExpiredRecipeCaptureBatch(db, actor, cutoff, 2)).count, 2);
    assert.equal(await bodies(older.id), 1);
    assert.equal(await bodies(due.id), 0);
    assert.equal((await purgeExpiredRecipeCaptureBatch(db, actor, cutoff)).count, 0);
  });
  assert.equal((await purgeExpiredRecipeCaptureBatch(db, actor, cutoff)).count, 1);
  assert.equal((await purgeExpiredRecipeCaptureBatch(db, actor, cutoff)).count, 0);
  assert.equal(await bodies(older.id), 0);
  assert.equal(await bodies(due.id), 0);
  assert.equal(await bodies(live.id), 2);
  for (const run of [older, due, live]) {
    assert.equal(
      (await db.importerRecipeCaptureRun.findUniqueOrThrow({ where: { id: run.id } }))
        .manifestSha256,
      run.manifestSha256,
    );
  }
  assert.equal(
    (await replayStoredRecipeCaptures(db, { id: live.id, ...actor }, cutoff)).status,
    "replayed",
  );
});

test("recipe rejection and stale supersession retain immutable exact-intent receipts", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("recipe-rejection");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const documents = lineupCaptures(origin, source.url);
  const select = (expectedGeneration: number, active: boolean) =>
    changeRecipeActivation(db, {
      sourceId: source.id,
      actorId: scope.actorId,
      expectedGeneration,
      reason: "Exercise recipe rejection",
      target: active ? { revision: 1, captures: documents } : null,
    });
  await select(0, true);
  await db.festivalSource.update({
    where: { id: source.id },
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  const stage = async () => {
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const observedAt = claim.lease.updatedAt.toISOString();
    const now = new Date().toISOString();
    const capture = await storeRecipeCaptures(
      db,
      { sourceId: source.id, revision: 1, actorId: scope.actorId },
      documents.map((document) => ({ ...document, observedAt })),
      { now, expiresAt: new Date(Date.parse(now) + 60_000).toISOString() },
      { id: claim.pin.attemptId, owner: claim.lease.owner, updatedAt: claim.lease.updatedAt },
    );
    const candidate = await stageRecipeReview(db, {
      captureId: capture.id,
      actorId: scope.actorId,
      sourceCommit: "a".repeat(40),
    });
    assert(candidate.status === "staged");
    return {
      claim,
      input: {
        candidateId: candidate.candidateId,
        captureId: capture.id,
        manifestSha256: capture.manifestSha256,
        actorId: scope.actorId,
        reason: "conflictingEvidence" as const,
      },
    };
  };
  const publicationCount = await db.catalogPublication.count();
  const outboxCount = await db.ingestionNotificationOutbox.count();
  const { claim, input } = await stage();
  const where = { id: input.candidateId };
  const decisionAudits = { action: "ingestion.recipe.reject", target: input.candidateId };
  const inspect = (candidateId = input.candidateId, actorId = input.actorId) =>
    inspectStagedRecipeReview(db, { candidateId, actorId });
  await assert.rejects(inspect(input.candidateId, user.id), /administrator/);
  await assert.rejects(inspect(randomUUID(), user.id), /administrator/);
  assert.deepEqual(await inspect(randomUUID()), { status: "notFound" });
  const candidateDecision = {
    reviewState: "REJECTED" as const,
    reviewActor: input.actorId,
    reviewedAt: new Date(),
  };
  await db.ingestionCandidate.update({ where, data: candidateDecision });
  try {
    assert.deepEqual(await inspect(), { status: "invalid" });
  } finally {
    await db.ingestionCandidate.update({
      where,
      data: { reviewState: "PENDING", reviewActor: null, reviewedAt: null },
    });
  }
  const review = await inspect();
  assert(review.status === "pendingMatch");
  assert.equal(review.captureId, input.captureId);
  assert.equal(review.manifestSha256, input.manifestSha256);
  assert.equal(review.observationPreview.batch.context.sourceId, scope.sourceId);
  assert.deepEqual(await inspect(), review);
  await assert.rejects(rejectRecipeReview(db, { ...input, actorId: user.id }), /administrator/);
  assert.deepEqual(await rejectRecipeReview(db, { ...input, candidateId: randomUUID() }), {
    status: "blocked",
    reason: "candidateNotPending",
  });
  assert.deepEqual(await rejectRecipeReview(db, { ...input, manifestSha256: "f".repeat(64) }), {
    status: "blocked",
    reason: "captureMismatch",
  });
  const editionWhere = { id: scope.editionId };
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "PARTIAL" } });
  assert.deepEqual(await inspect(), {
    status: "pendingBlocked",
    captureId: input.captureId,
    reason: "catalogueChanged",
  });
  assert.deepEqual(await rejectRecipeReview(db, input), {
    status: "blocked",
    reason: "catalogueChanged",
  });
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "TBA" } });
  assert.equal((await db.ingestionCandidate.findUniqueOrThrow({ where })).reviewState, "PENDING");
  assert.equal(await db.adminAuditEntry.count({ where: decisionAudits }), 0);

  // An audit write failure must not leave the candidate rejected with no recoverable receipt.
  await db.$executeRaw`
    CREATE FUNCTION fail_fixture_recipe_rejection() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION 'fixture recipe rejection audit unavailable';
    END;
    $$
  `;
  try {
    await db.$executeRaw`
      CREATE TRIGGER fail_fixture_recipe_rejection BEFORE INSERT ON "AdminAuditEntry"
      FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.reject') EXECUTE FUNCTION fail_fixture_recipe_rejection()
    `;
    await assert.rejects(
      rejectRecipeReview(db, input),
      /fixture recipe rejection audit unavailable/,
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_fixture_recipe_rejection ON "AdminAuditEntry"`;
    await db.$executeRaw`DROP FUNCTION fail_fixture_recipe_rejection()`;
  }
  assert.equal((await db.ingestionCandidate.findUniqueOrThrow({ where })).reviewState, "PENDING");
  assert.equal(await db.adminAuditEntry.count({ where: decisionAudits }), 0);

  const concurrent = await Promise.allSettled([
    rejectRecipeReview(db, input),
    rejectRecipeReview(db, input),
  ]);
  const first = await rejectRecipeReview(db, input);
  assert(first.status === "rejected");
  assert(
    concurrent.some(
      (result) => result.status === "fulfilled" && result.value.status === "rejected",
    ),
  );
  for (const result of concurrent) {
    if (result.status === "fulfilled") assert.deepEqual(result.value, first);
    else assert.equal(result.reason.code, "P2034");
  }
  assert.deepEqual(await rejectRecipeReview(db, input), first);
  assert.deepEqual(
    await stageRecipeReview(db, {
      captureId: input.captureId,
      actorId: input.actorId,
      sourceCommit: "a".repeat(40),
    }),
    { status: "blocked", reason: "candidateNotPending" },
  );
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({ where });
  assert.equal(candidate.reviewState, "REJECTED");
  assert.equal(candidate.reviewActor, scope.actorId);
  assert.equal(candidate.publishable, false);
  assert.equal(candidate.publishedAt, null);
  const rejected = {
    status: "rejected",
    captureId: input.captureId,
    auditId: first.auditId,
    manifestSha256: input.manifestSha256,
    reason: input.reason,
    reviewedAt: candidate.reviewedAt?.toISOString(),
  };
  assert.deepEqual(await inspect(), rejected);
  const [audit] = await db.adminAuditEntry.findMany({ where: decisionAudits });
  assert.equal(audit.id, first.auditId);
  assert.deepEqual(audit.metadata, {
    version: 1,
    intent: {
      captureId: input.captureId,
      manifestSha256: input.manifestSha256,
      reason: input.reason,
    },
    attemptPinId: claim.pin.attemptId,
    sourceId: source.id,
    editionId: scope.editionId,
    generation: 1,
    bindingRevision: 1,
    recipeRevision: 1,
  });
  await assert.rejects(
    db.adminAuditEntry.update({ where: { id: audit.id }, data: { metadata: {} } }),
    /append-only/,
  );
  for (const change of [
    { reason: "outOfScope" as const },
    { captureId: randomUUID() },
    { manifestSha256: "f".repeat(64) },
  ]) {
    assert.deepEqual(await rejectRecipeReview(db, { ...input, ...change }), {
      status: "blocked",
      reason: "decisionConflict",
    });
  }
  const otherAdmin = await db.user.create({
    data: { role: "ADMIN", email: "recipe-rejection-other-administrator@example.test" },
  });
  await db.ingestionCandidate.update({ where, data: { reviewActor: otherAdmin.id } });
  try {
    assert.deepEqual(await inspect(), { status: "invalid" });
    assert.deepEqual(await rejectRecipeReview(db, input), {
      status: "blocked",
      reason: "decisionConflict",
    });
  } finally {
    await db.ingestionCandidate.update({ where, data: { reviewActor: input.actorId } });
  }
  assert.deepEqual(await rejectRecipeReview(db, { ...input, actorId: otherAdmin.id }), {
    status: "blocked",
    reason: "decisionConflict",
  });

  assert.equal(await releaseOwnedSourceLease(db, claim.lease), true);
  const next = await stage();
  const lineage = {
    captureId: next.input.captureId,
    manifestSha256: next.input.manifestSha256,
    attemptPinId: next.claim.pin.attemptId,
    sourceId: source.id,
    editionId: scope.editionId,
    revision: 1,
    generation: 1,
    expectedGeneration: 3,
  };
  const supersession = {
    candidateId: next.input.candidateId,
    actorId: scope.actorId,
    intent: { ...lineage, reason: "Discard the previous generation after rollback" },
  };
  const staleWhere = { id: supersession.candidateId };
  const supersessionAudit = {
    action: "ingestion.recipe.supersede",
    target: supersession.candidateId,
  };
  const close = (checks = {}, actorId = supersession.actorId) =>
    supersedeRecipeReview(db, {
      ...supersession,
      actorId,
      intent: { ...supersession.intent, ...checks },
    });
  assert.deepEqual(await close({ expectedGeneration: 1 }), {
    status: "blocked",
    reason: "attemptNotSuperseded",
  });
  assert.deepEqual(await close(), { status: "blocked", reason: "selectionChanged" });
  await assert.rejects(() => close({}, user.id), /administrator/);
  await select(1, false);
  await select(2, true);
  assert.deepEqual(await inspect(next.input.candidateId), {
    status: "pendingBlocked",
    captureId: next.input.captureId,
    reason: "attemptNotCurrent",
    supersession: lineage,
  });
  assert.deepEqual(await rejectRecipeReview(db, next.input), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  assert.equal(
    (await db.ingestionCandidate.findUniqueOrThrow({ where: staleWhere })).reviewState,
    "PENDING",
  );
  assert.deepEqual(await close(), { status: "blocked", reason: "attemptLeaseLive" });
  assert.deepEqual(await close({ expectedGeneration: 2 }), {
    status: "blocked",
    reason: "selectionChanged",
  });
  for (const mismatch of [
    { sourceId: "foreign-source" },
    { editionId: "foreign-edition" },
    { revision: 2 },
    { generation: 2 },
    { attemptPinId: claim.pin.attemptId },
    { captureId: input.captureId },
    { manifestSha256: "f".repeat(64) },
  ]) {
    assert.deepEqual(await close(mismatch), { status: "blocked", reason: "captureMismatch" });
  }
  assert.equal(await db.adminAuditEntry.count({ where: supersessionAudit }), 0);
  assert.equal(await releaseOwnedSourceLease(db, next.claim.lease), true);
  const expiredCapture = { id: next.input.captureId, actorId: scope.actorId };
  await purgeExpiredRecipeCaptureBodies(db, expiredCapture, new Date("2099-01-01").toISOString());
  const sourceBefore = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });
  const staleBefore = await db.ingestionCandidate.findUniqueOrThrow({ where: staleWhere });
  const providerJobsBefore = await db.catalogPlaylistRefresh.count();
  const concurrentDecisions = await Promise.allSettled([close(), close()]);
  const closed = await close();
  assert.equal(closed.status, "superseded");
  assert(concurrentDecisions.some((result) => result.status === "fulfilled"));
  for (const result of concurrentDecisions) {
    if (result.status === "fulfilled") assert.deepEqual(result.value, closed);
    else assert(isPrismaSerializationConflict(result.reason));
  }
  assert(closed.status === "superseded");
  assert.deepEqual(await db.ingestionCandidate.findUniqueOrThrow({ where: staleWhere }), {
    ...staleBefore,
    reviewState: "SUPERSEDED",
    reviewActor: scope.actorId,
    reviewedAt: new Date(closed.reviewedAt),
  });
  assert.deepEqual(await inspect(next.input.candidateId), {
    ...closed,
    captureId: next.input.captureId,
    manifestSha256: next.input.manifestSha256,
  });
  const [disposition] = await db.adminAuditEntry.findMany({ where: supersessionAudit });
  assert.equal(disposition.id, closed.auditId);
  assert.deepEqual(disposition.metadata, {
    version: 1,
    intent: supersession.intent,
    reviewedAt: closed.reviewedAt,
  });
  assert.equal(await db.adminAuditEntry.count({ where: supersessionAudit }), 1);
  assert.deepEqual(await close({ reason: "Different disposition" }), {
    status: "blocked",
    reason: "decisionConflict",
  });
  assert.deepEqual(await close({}, otherAdmin.id), {
    status: "blocked",
    reason: "decisionConflict",
  });
  assert.deepEqual(
    await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } }),
    sourceBefore,
  );
  assert.equal(await db.catalogPlaylistRefresh.count(), providerJobsBefore);
  await select(3, false);
  assert.deepEqual(await close(), closed);
  const staleCapture = { id: input.captureId, actorId: scope.actorId };
  await purgeExpiredRecipeCaptureBodies(db, staleCapture, new Date("2099-01-01").toISOString());
  assert.deepEqual(await replayStoredRecipeCaptures(db, staleCapture, new Date().toISOString()), {
    status: "unavailable",
    reason: "missingDocument",
  });
  assert.deepEqual(await inspect(), rejected);
  assert.deepEqual(await rejectRecipeReview(db, input), first);
  await assert.rejects(rejectRecipeReview(db, { ...input, actorId: user.id }), /administrator/);
  assert.equal(await db.adminAuditEntry.count({ where: decisionAudits }), 1);
  assert.equal(await db.catalogPublication.count(), publicationCount);
  assert.equal(await db.ingestionNotificationOutbox.count(), outboxCount);
});

test("claimed recipe worker retains evidence and stages only for its own live claim", async () => {
  const { origin, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("recipe-worker");
  const docs = lineupCaptures(origin, source.url);
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const select = (expectedGeneration: number, active: boolean) =>
    changeRecipeActivation(db, {
      sourceId: source.id,
      actorId: scope.actorId,
      expectedGeneration,
      reason: "Exercise the native worker boundary",
      target: active ? { revision: 1, captures: docs } : null,
    });
  await select(0, true);
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      consecutiveFailures: 1,
      lastSuccessAt: new Date("2026-01-01"),
    },
  });
  const claim = await claimRecipeSourceLease(db, { ...scope, owner: randomUUID(), ttlMs: 120_000 });
  assert(claim);
  const before = await db.festivalSource.findUniqueOrThrow({ where });
  const publications = await db.catalogPublication.count();
  const outbox = await db.ingestionNotificationOutbox.count();
  const options = { trigger: "SCHEDULE" as const, sourceCommit: "a".repeat(40) };
  const requests: string[] = [];
  const request = () => async (url: string) => {
    requests.push(url);
    const doc = docs.find((doc) => doc.url === url);
    assert(doc);
    return new Response(doc.body, { headers: { "Content-Type": "text/html" } });
  };
  const budget = await createPostgresRecipeOriginBudget(db)(origin);
  assert("finish" in budget);
  try {
    assert.deepEqual(await runClaimedRecipe(db, claim, options, request), {
      status: "deferred",
      denial: { reason: "originBusy", stepId: "page" },
      failures: [{ reason: "originBusy", stepId: "page" }],
    });
    assert.deepEqual(requests, []);
    assert.equal(
      await db.importerRecipeCaptureRun.findUnique({ where: { pinId: claim.pin.attemptId } }),
      null,
    );
  } finally {
    await budget.finish();
  }
  await assert.rejects(
    runClaimedRecipe(
      db,
      { ...claim, lease: { ...claim.lease, owner: randomUUID() } },
      options,
      request,
    ),
    /attempt is no longer active/,
  );
  assert.equal(
    await db.importerRecipeCaptureRun.findUnique({ where: { pinId: claim.pin.attemptId } }),
    null,
  );
  assert.deepEqual(requests, [], "a stale owner does not acquire or consume origin budget");
  const staged = await runClaimedRecipe(db, claim, options, request);
  assert.equal(staged.status, "staged");
  assert(staged.status === "staged");
  assert.deepEqual(staged.failures, []);
  assert.deepEqual(
    requests,
    docs.map((doc) => doc.url),
  );
  const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: staged.captureId },
  });
  assert.equal(capture.recordedBy, "runtime:recipe-importer");
  assert.equal(capture.pinId, claim.pin.attemptId);
  const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
  assert.equal(manifest?.version, 2);
  assert.deepEqual(
    manifest.documents.map(({ acquisition }) => acquisition),
    docs.map(({ url }) => ({
      requestedUrl: url,
      finalUrl: url,
      redirects: [],
      status: 200,
      contentType: "text/html",
    })),
  );
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { id: staged.candidateId },
    include: { run: true },
  });
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(candidate.publishable, false);
  assert.equal(candidate.run.trigger, "SCHEDULE");
  const audits = await db.adminAuditEntry.findMany({
    where: { action: "ingestion.recipe.stage", target: staged.candidateId },
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actorId, null);
  assert.equal(audits[0].actorLabel, capture.recordedBy);
  const worker = {
    id: claim.pin.attemptId,
    owner: claim.lease.owner,
    updatedAt: claim.lease.updatedAt,
  };
  const stage = (identity = worker) =>
    stageWorkerRecipeReview(db, { ...options, worker: identity, captureId: capture.id });
  assert.equal((await stage({ ...worker, owner: randomUUID() })).status, "blocked");
  assert.equal((await stage({ ...worker, id: randomUUID() })).status, "blocked");
  assert.deepEqual(await stage(), { status: "staged", candidateId: staged.candidateId });
  const now = new Date().toISOString();
  await assert.rejects(
    replayStoredRecipeCaptures(db, { id: capture.id, actorId: user.id }, now),
    /administrator/,
  );
  assert.equal(
    (await replayStoredRecipeCaptures(db, { id: capture.id, actorId: scope.actorId }, now)).status,
    "replayed",
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), before);
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.ingestionNotificationOutbox.count(), outbox);

  await select(1, false);
  assert.equal((await stage()).status, "blocked");
  assert.equal(await releaseOwnedSourceLease(db, claim.lease), true);
  await select(2, true);
  const retry = await claimRecipeSourceLease(db, { ...scope, owner: randomUUID(), ttlMs: 120_000 });
  assert(retry);
  const beforeRetry = await db.festivalSource.findUniqueOrThrow({ where });
  const partial = await runClaimedRecipe(
    db,
    retry,
    options,
    () => async (url) =>
      url === docs[0].url
        ? new Response(Buffer.from(docs[0].body))
        : new Response(null, { status: 502 }),
  );
  assert.equal(partial.status, "blocked");
  assert("captureId" in partial);
  assert.deepEqual(partial.failures, [{ reason: "http", status: 502, stepId: "lineup" }]);
  const replay = await replayStoredRecipeCaptures(
    db,
    { id: partial.captureId, actorId: scope.actorId },
    new Date().toISOString(),
  );
  assert.equal(replay.status, "replayed");
  assert.deepEqual(replay.acquisitionFailures, partial.failures);
  const resumedPartial = await runClaimedRecipe(db, retry, options, () => {
    assert.fail("resuming a sealed partial capture cannot trigger another acquisition");
  });
  assert.deepEqual(resumedPartial, { ...partial, resumed: true });
  assert.equal(
    await db.ingestionAttempt.count({ where: { recipeCaptureId: partial.captureId } }),
    0,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), beforeRetry);
  assert.equal(await releaseOwnedSourceLease(db, retry.lease), true);
});

test("due claims use the original time, owner, lease duration and manual scope", async (t) => {
  await isolateDueSources(t);
  const { source, edition } = await createFixture("claim-options-snapshot");
  const where = { id: source.id };
  const time = Date.now();
  const nextRunAt = new Date(time + 30_000);
  await db.festivalSource.update({
    where,
    data: {
      cadenceSeconds: 86400,
      parserKey: "manual_review",
      configurationBackfilledAt: new Date(time - 5000),
      nextRunAt,
    },
  });
  const owner = randomUUID();
  const scope = { sourceId: source.id, editionId: edition.id };
  const intent = { owner, now: new Date(time), ttlMs: 120_000, limit: 1 };
  const scheduled = claimDueSources(db, intent);
  Object.assign(intent, { owner: "invalid", ttlMs: 1, manualSource: scope });
  intent.now.setTime(nextRunAt.getTime());
  assert.deepEqual(
    await scheduled,
    [],
    "a scheduled claim cannot be turned into a manual override",
  );
  const manual = {
    ...intent,
    owner,
    ttlMs: 120_000,
    now: new Date(time),
    manualSource: { ...scope },
  };
  const claimed = claimDueSources(db, manual);
  manual.manualSource.sourceId = "other-source";
  manual.now.setTime(0);
  assert.deepEqual(await claimed, [{ id: source.id, updatedAt: new Date(time) }]);
  assert.equal(await releaseOwnedSourceLease(db, { ...where, owner }), true);

  const due = { owner, now: new Date(nextRunAt), ttlMs: 120_000 };
  const native = claimNextDueSource(db, due);
  Object.assign(due, { owner: "invalid", ttlMs: 1 });
  due.now.setTime(0);
  assert.deepEqual(await native, {
    kind: "legacy",
    lease: { id: source.id, owner, updatedAt: nextRunAt },
  });
  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(row.leaseOwner, owner);
  assert.equal(row.leaseExpiresAt?.getTime(), nextRunAt.getTime() + 120_000);
  assert.equal(await releaseOwnedSourceLease(db, { ...where, owner }), true);
});

test("organizer failure wake-ups only fence relevant catalogue evidence", async (t) => {
  const { edition, source, scope } = await createFixture("organizer-failure-wakeup");
  const where = { id: source.id };
  const editionWhere = { id: edition.id };
  const dates = { startDate: new Date("2027-07-01"), endDate: new Date("2027-07-04") };
  await db.festivalEdition.update({ where: editionWhere, data: dates });
  await db.festivalSource.update({
    where,
    data: {
      url: organizerTermsUrl,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  await registerRecipeDraft(db, scope, organizerFixtureBinding, organizerFixtureRecipe);
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise the organizer failure wake-up fence",
    target: {
      revision: 1,
      captures: [
        {
          format: "html",
          observedAt: new Date().toISOString(),
          url: organizerTermsUrl,
          body: organizerTermsHtml(),
        },
      ],
    },
  });
  const artist = await db.artist.create({
    data: {
      name: "Synthetic unrelated lineup artist",
      slug: "recipe-organizer-unrelated-lineup",
      identityState: "UNRESOLVED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
      genres: [],
    },
  });
  const entry = await db.lineupEntry.create({
    data: { editionId: edition.id, artistId: artist.id, billing: "LINEUP", position: 0 },
  });
  const cases = [
    { body: null, notice: "fetch_error" },
    { body: organizerTermsHtml("unknown dates"), notice: "parser_error" },
    { body: organizerTermsHtml("2-3-4-5 July 2027"), notice: "recipeEditionDatesMismatch" },
    { body: organizerTermsHtml(), notice: "review" },
  ] as const;
  const outboxKeys: string[] = [];
  t.after(() => db.operationalState.deleteMany({ where: { key: { in: outboxKeys } } }));
  const ready = { ready: true, obsolete: false };
  const obsolete = { ready: false, obsolete: true };
  for (const [index, { body, notice }] of cases.entries()) {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(0) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    await executeDueRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async () =>
        body === null
          ? new Response(null, { status: 404 })
          : new Response(body, { headers: { "content-type": "text/html" } }),
    );
    const { attemptId } = claim.pin;
    outboxKeys.push("import-event-recipe-" + attemptId);
    const queued = await readRecipeImportEvent(db, attemptId);
    assert(queued);
    const { event } = await prepareImportEvent(db, queued);
    assert(event?.kind === "recipe");
    assert.equal(event.notice, notice);
    assert.deepEqual(await verifyDispatchEvent(db, event), ready);
    await db.lineupEntry.update({
      where: { id: entry.id },
      data: { position: index + 1 },
    });
    assert.deepEqual(await verifyDispatchEvent(db, event), notice === "review" ? obsolete : ready);
    if (notice === "recipeEditionDatesMismatch") {
      for (const [field, changed] of [
        ["startDate", new Date("2027-07-02")],
        ["endDate", new Date("2027-07-05")],
      ] as const) {
        await db.festivalEdition.update({ where: editionWhere, data: { [field]: changed } });
        assert.deepEqual(await verifyDispatchEvent(db, event), obsolete);
        await db.festivalEdition.update({ where: editionWhere, data: dates });
        assert.deepEqual(await verifyDispatchEvent(db, event), ready);
      }
    }
  }
});

test("recipe health and old legacy capabilities do not reappear after rollback", async (t) => {
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("health-fence");
  const where = { id: source.id };
  const time = new Date(Date.now() - 10_000);
  await db.festivalSource.update({
    where,
    data: {
      cadenceSeconds: 86400,
      parserKey: "manual_review",
      configurationBackfilledAt: time,
      lastAttemptAt: time,
      nextRunAt: null,
    },
  });
  const run = await db.ingestionRun.create({
    data: { trigger: "TEST", schemaVersion: 1, sourceCommit: "a".repeat(40) },
  });
  await db.ingestionAttempt.create({
    data: {
      festivalSlug: source.festivalSlug,
      requestedUrl: source.url,
      runId: run.id,
      durationMs: 0,
      parserVersions: {},
      startedAt: time,
      endedAt: time,
      status: "FAILED",
    },
  });
  const old = await inspectSource(db, source.id);
  assert(old?.attempt);
  const repairContext = {
    sourceId: source.id,
    festivalSlug: source.festivalSlug,
    sourceUrl: source.url,
    year: source.editionYear,
    parserKey: "manual_review",
  };
  const repairs: string[] = [];
  t.after(() =>
    db.operationalState.deleteMany({
      where: {
        key: { in: repairs.flatMap((id) => ["parser-repair-" + id, "import-event-" + id]) },
      },
    }),
  );
  async function queueRepair(context: Record<string, unknown>, issueId: string) {
    const id = await enqueueParserRepair(db, { ...context, issueId });
    repairs.push(id);
    return id;
  }
  const leasedId = await queueRepair(repairContext, "a".repeat(64));
  const pendingId = await queueRepair(repairContext, old.issueId);
  const unrelated = (await createFixture("legacy-repair-unrelated")).source;
  const unrelatedId = await queueRepair({ sourceId: unrelated.id }, "b".repeat(64));
  const leasedRepair = await claimParserRepair(db, leasedId);
  const pending = { kind: "repair", repairId: pendingId } as const;
  const oldEvent = (await prepareImportEvent(db, pending)).event;
  assert(oldEvent);
  const repairRow = (id: string) =>
    db.operationalState.findUniqueOrThrow({ where: { key: "parser-repair-" + id } });
  const repairHistory = await Promise.all(repairs.map(repairRow));
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const change = (expectedGeneration: number, active: boolean) =>
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration,
      reason: "Exercise the legacy review mode fence",
      target: active ? { revision: 1, captures: lineupCaptures(origin, source.url) } : null,
    });
  await change(0, true);
  assert.equal(await inspectSource(db, source.id), null);
  assert.equal((await prepareImportEvent(db, pending)).event, undefined);
  const recipe = await claimRecipeSourceLease(db, {
    ...scope,
    owner: randomUUID(),
    ttlMs: 120_000,
  });
  assert(recipe);
  const after = new Date(recipe.lease.updatedAt.getTime() + 1);
  assert.equal(
    await completeRecipeSourceLease(
      db,
      { ...recipe.lease, now: after, outcome: "parser_error" },
      recipe.pin,
    ),
    true,
  );
  assert.equal((await db.festivalSource.findUniqueOrThrow({ where })).consecutiveFailures, 1);
  await change(1, false);
  assert.equal(await inspectSource(db, source.id), null);
  await assert.rejects(claimAgentIssue(db, source.id, old.issueId), { code: "stale" });
  assert.deepEqual(await verifyDispatchEvent(db, oldEvent), { ready: false, obsolete: true });
  assert.deepEqual(await prepareImportEvent(db, { kind: "repair", repairId: leasedId }), {});
  const listed = (await listParserRepairs(db)).issues.map((issue) => issue.repairId);
  assert.ok(!listed.includes(leasedId) && !listed.includes(pendingId));
  assert.ok(listed.includes(unrelatedId));
  await assert.rejects(claimParserRepair(db, pendingId), { code: "stale" });
  await assert.rejects(
    configureParserRepair(db, {
      repairId: leasedId,
      leaseToken: leasedRepair.leaseToken,
      expectedParserKey: repairContext.parserKey,
      followLinkPattern: null,
    }),
    { code: "stale" },
  );
  const commit = "b".repeat(40);
  const originalCommit = process.env.DEPLOYED_COMMIT;
  process.env.DEPLOYED_COMMIT = commit;
  t.after(() => {
    if (originalCommit === undefined) delete process.env.DEPLOYED_COMMIT;
    else process.env.DEPLOYED_COMMIT = originalCommit;
  });
  const decision = {
    action: "apply",
    reason: "Synthetic evidence for a legacy source retarget",
    source: { url: source.url, strategies: ["json_ld_event"], refreshPolicy: "weekly" },
    evidence: [
      {
        field: "source",
        url: source.url,
        checkedAt: new Date().toISOString(),
        contentHash: "a".repeat(64),
        excerpt: "Synthetic source evidence.",
      },
    ],
  };
  await assert.rejects(
    configureParserRepairSource(db, leasedId, leasedRepair.leaseToken, decision, commit),
    { code: "stale" },
  );
  assert.deepEqual(await Promise.all(repairs.map(repairRow)), repairHistory);

  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert(row.nextRunAt);
  const owner = randomUUID();
  const [legacy] = await claimDueSources(db, {
    owner,
    now: row.nextRunAt,
    ttlMs: 120_000,
    limit: 1,
    manualSource: scope,
  });
  assert(legacy);
  assert.equal(
    await completeSourceLease(db, {
      ...legacy,
      owner,
      now: row.nextRunAt,
      outcome: "parser_error",
    }),
    true,
  );
  const current = await inspectSource(db, source.id);
  assert.equal(current?.kind, "failure");
  assert.notEqual(current.issueId, old.issueId);
  assert.equal(current.attempt, null, "legacy health cannot reuse a pre-transition attempt");
  await assert.rejects(claimAgentIssue(db, source.id, old.issueId), { code: "stale" });
  const fresh = await db.ingestionAttempt.create({
    data: {
      festivalSlug: source.festivalSlug,
      requestedUrl: source.url,
      runId: run.id,
      durationMs: 0,
      parserVersions: {},
      startedAt: legacy.updatedAt,
      endedAt: legacy.updatedAt,
      status: "FAILED",
    },
  });
  const freshIssue = await inspectSource(db, source.id);
  assert.equal(freshIssue?.attempt?.id, fresh.id);
  assert.notEqual(freshIssue.issueId, old.issueId);
  const freshRepairId = await queueRepair(repairContext, freshIssue.issueId);
  assert.ok((await prepareImportEvent(db, { kind: "repair", repairId: freshRepairId })).event);
  assert.equal((await claimParserRepair(db, freshRepairId)).repairId, freshRepairId);
});

for (const [partial, deprecateAfter] of [
  [false, false],
  [true, false],
  [true, true],
]) {
  const scenario = deprecateAfter ? "later automatic deprecation" : `partial=${partial}`;
  test(`completed recipe evidence remains reviewable with ${scenario}`, async () => {
    const { origin, source, scope, edition, makeBinding, makeRecipe } = await createFixture(
      `review-handoff-${partial}-${deprecateAfter}`,
    );
    const docs = lineupCaptures(origin, source.url);
    const recipe = makeRecipe(1, ".old");
    const steps = recipe.steps.map((step) =>
      step.id === "lineup" ? { ...step, required: false } : step,
    );
    await registerRecipeDraft(db, scope, makeBinding(1), { ...recipe, steps });
    const select = (expectedGeneration: number, active: boolean) =>
      changeRecipeActivation(db, {
        ...scope,
        expectedGeneration,
        reason: "Exercise the completed attempt fence",
        target: active ? { revision: 1, captures: docs } : null,
      });
    await select(0, true);
    const where = { id: source.id };
    const previousSuccess = new Date("2026-01-01");
    const hour = 3_600_000;
    const failureStartedAt = new Date(
      Date.now() - 21 * 86_400_000 + (deprecateAfter ? hour : -hour),
    );
    await db.festivalSource.update({
      where,
      data: {
        enabled: true,
        parserKey: "manual_review",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
        consecutiveFailures: 1,
        failureStartedAt,
        deprecatedAt: partial ? null : failureStartedAt,
        lastSuccessAt: previousSuccess,
      },
    });
    const claim = () =>
      claimRecipeSourceLease(db, { ...scope, owner: randomUUID(), ttlMs: 120_000 });
    const selected = await claim();
    assert(selected);
    const worker = {
      id: selected.pin.attemptId,
      owner: selected.lease.owner,
      updatedAt: selected.lease.updatedAt,
    };
    const options = { sourceCommit: "a".repeat(40), trigger: "SCHEDULE" as const };
    const staged = partial
      ? await runClaimedRecipe(
          db,
          selected,
          options,
          () => async (url) =>
            url === docs[1].url
              ? new Response(null, { status: 502 })
              : new Response(Buffer.from(docs[0].body)),
        )
      : await (async () => {
          // Simulate process interruption after persistence but before staging.
          const observedAt = new Date().toISOString();
          const stored = await storeWorkerRecipeCaptures(
            db,
            { ...scope, revision: 1 },
            docs.map((doc) => ({ ...doc, observedAt })),
            worker,
            docs.map(({ url }) => ({
              requestedUrl: url,
              finalUrl: url,
              redirects: [],
              status: 200,
              contentType: null,
            })),
          );
          const resume = () =>
            runClaimedRecipe(db, selected, options, () => {
              throw new Error("A sealed attempt must not request the network again");
            });
          const first = await resume();
          assert(first.status === "staged");
          assert.equal(first.captureId, stored.id);
          assert.deepEqual(await resume(), first);
          return first;
        })();
    assert(staged.status === "staged");
    const { captureId, candidateId } = staged;
    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: captureId },
    });
    const check = (
      override: Partial<{ candidateId: string; actorId: string; manifestSha256: string }> = {},
    ) =>
      db.$transaction(
        (tx) =>
          lockCompletedRecipeCandidate(tx, {
            candidateId,
            captureId,
            actorId: scope.actorId,
            manifestSha256: capture.manifestSha256,
            ...override,
          }),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    assert.deepEqual(await check(), { status: "blocked", reason: "attemptNotCurrent" });
    const complete = (candidate = candidateId, identity = worker) =>
      completeStagedRecipeReview(db, { captureId, candidateId: candidate, worker: identity });
    const getSource = () => db.festivalSource.findUniqueOrThrow({ where });
    const before = await getSource();
    assert.equal((await complete(randomUUID())).status, "blocked");
    assert.equal(
      (await complete(candidateId, { ...worker, owner: randomUUID() })).status,
      "blocked",
    );
    assert.deepEqual(await getSource(), before);
    assert.deepEqual(await complete(), {
      status: "completed",
      outcome: partial ? "fetch_error" : "success",
    });
    const completed = await getSource();
    assert.equal(completed.leaseOwner, null);
    assert.equal(completed.reviewPinId, selected.pin.attemptId);
    assert.equal(completed.consecutiveFailures, partial ? 2 : 0);
    assert.equal(Boolean(completed.deprecatedAt), partial && !deprecateAfter);
    assert.deepEqual(completed.lastSuccessAt, partial ? previousSuccess : completed.lastAttemptAt);
    assert.equal((await complete()).status, "blocked");
    assert.deepEqual(await getSource(), completed);
    if (deprecateAfter) {
      const afterDeadline = new Date(failureStartedAt.getTime() + 21 * 86_400_000 + 1_000);
      await markDeprecatedSources(db, afterDeadline);
      const deprecated = await getSource();
      assert.deepEqual(deprecated, { ...completed, deprecatedAt: afterDeadline });
    }
    const ready = await check();
    assert.equal(ready.status, "applicationMatch");
    assert.deepEqual(await check({ manifestSha256: "f".repeat(64) }), {
      status: "blocked",
      reason: "captureMismatch",
    });
    assert.deepEqual(await check({ candidateId: randomUUID() }), {
      status: "blocked",
      reason: "candidateNotPending",
    });
    const candidateWhere = { id: candidateId };
    const storedCandidate = await db.ingestionCandidate.findUniqueOrThrow({
      where: candidateWhere,
    });
    await db.ingestionCandidate.update({
      where: candidateWhere,
      data: { sourceYear: storedCandidate.sourceYear! - 1 },
    });
    assert.deepEqual(await check(), { status: "blocked", reason: "candidateNotPending" });
    await db.ingestionCandidate.update({
      where: candidateWhere,
      data: { sourceYear: storedCandidate.sourceYear },
    });
    const key = { candidateId, actorId: scope.actorId };
    const inspect = () => inspectStagedRecipeReview(db, key);
    const pending = await inspect();
    assert(pending.status === "pendingMatch");
    assert.equal(pending.collectionOutcome, partial ? "fetch_error" : "success");
    assert.deepEqual(
      pending.acquisitionFailures,
      partial ? [{ reason: "http", status: 502, stepId: "lineup" }] : undefined,
    );
    const observationPreview = pending.observationPreview;
    assert.equal(observationPreview.requiredCollectionComplete, true);
    assert.deepEqual(
      observationPreview.batch.steps.map(({ outcome }) => outcome),
      ["collected", partial ? "failed" : "collected"],
    );
    assert.equal(
      observationPreview.review.some(({ reason }) => reason === "artistUnresolved"),
      !partial,
    );
    assert.equal(
      (await inspectRecipeReviewInput(db, { id: captureId, actorId: scope.actorId })).status,
      "blocked",
      "completed evidence allows a decision but never a new staging operation",
    );
    if (partial) {
      await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "CONFIRMED" } });
      assert.deepEqual(await inspect(), {
        status: "pendingBlocked",
        reason: "catalogueChanged",
        captureId,
      });
      assert.deepEqual(await check(), { status: "blocked", reason: "catalogueChanged" });
      await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "TBA" } });
      assert.equal(
        (
          await rejectRecipeReview(db, {
            ...key,
            captureId,
            manifestSha256: pending.manifestSha256,
            reason: "insufficientEvidence",
          })
        ).status,
        "rejected",
      );
      assert.deepEqual(await check(), { status: "blocked", reason: "candidateNotPending" });
      await select(1, false);
      assert.equal((await inspect()).status, "rejected");
    } else {
      await db.adminAuditEntry.create({
        data: {
          actorId: scope.actorId,
          actorLabel: "administrator",
          action: "ingestion.recipe.stage",
          target: candidateId,
          metadata: { captureId },
        },
      });
      assert.deepEqual(await check(), { status: "blocked", reason: "stagingMismatch" });
      await db.festivalSource.update({ where, data: { nextRunAt: null } });
      assert.deepEqual(await check(), { status: "blocked", reason: "attemptNotCurrent" });
      assert.equal(
        (await inspect()).status,
        "pendingBlocked",
        "a newer source version blocks review",
      );
      const replacement = await claim();
      assert(replacement);
      assert.equal(await releaseOwnedSourceLease(db, replacement.lease), true);
      assert.equal((await getSource()).reviewPinId, null);
      await select(1, false);
      await select(2, true);
      assert.equal(
        (await inspect()).status,
        "pendingBlocked",
        "same-revision rollback does not revive review",
      );
    }
  });
}

test("direct organizer review fences observed dates and retains evidence after capture expiry", async (t) => {
  const { edition, source, scope, user } = await createFixture("direct-organizer-dates");
  await db.user.upsert({
    where: { id: OPERATOR_ID },
    create: { id: OPERATOR_ID, email: OPERATOR_EMAIL, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  const draftRevision = 4;
  const dates = { startDate: "2027-07-01", endDate: "2027-07-04" };
  const dateLocator = organizerFixtureRecipe.steps[0].organizerInterval.selector;
  const proof = { ...dates, selector: dateLocator };
  const where = { id: source.id };
  const sourceCommit = "a".repeat(40);
  const authorization = "Bearer " + "synthetic-organizer-event-secret".repeat(2);
  const previous = {
    IMPORT_AGENT_SECRET: process.env.IMPORT_AGENT_SECRET,
    DEPLOYED_COMMIT: process.env.DEPLOYED_COMMIT,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.IMPORT_AGENT_SECRET = authorization.slice(7);
  process.env.DEPLOYED_COMMIT = sourceCommit;
  const eventEndpoint = "https://example.test/api/ingestion/agent/";
  const readiness = async (event: DispatchEvent, authenticated = true) => {
    const url = new URL(eventEndpoint);
    url.searchParams.set("mode", "event");
    url.searchParams.set("event", JSON.stringify(event));
    const response = await importAgentGet(
      new Request(url, {
        headers: authenticated ? { authorization } : {},
      }),
    );
    return authenticated ? response.json() : response.status;
  };
  const post = (body: object) =>
    importAgentPost(
      new Request(eventEndpoint, {
        method: "POST",
        headers: { authorization },
        body: JSON.stringify(body),
      }),
    );
  const obsolete = { ready: false, obsolete: true };
  const ready = { ready: true, obsolete: false };
  const lastSuccessAt = new Date("2026-01-01");
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { startDate: new Date(dates.startDate), endDate: new Date(dates.endDate) },
  });
  await db.festivalSource.update({
    where,
    data: {
      url: organizerTermsUrl,
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      lastSuccessAt,
    },
  });
  const priorRepair = {
    sourceId: source.id,
    festivalSlug: source.festivalSlug,
    year: 2027,
    sourceUrl: organizerTermsUrl,
    parserKey: "manual_review",
  };
  const heldRepairId = await enqueueParserRepair(db, { ...priorRepair, issueId: "a".repeat(64) });
  const heldRepair = await claimParserRepair(db, heldRepairId);
  const pendingRepairId = await enqueueParserRepair(db, {
    ...priorRepair,
    issueId: "b".repeat(64),
  });
  await registerRecipeDraft(
    db,
    { ...scope, draftRevision },
    organizerFixtureBinding,
    organizerFixtureRecipe,
  );
  const activation = {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise direct organizer interval review in a disposable database",
    target: {
      revision: draftRevision,
      captures: [
        {
          format: "html" as const,
          observedAt: new Date().toISOString(),
          url: organizerTermsUrl,
          body: organizerTermsHtml(),
        },
      ],
    },
  };
  await changeRecipeActivation(db, activation);
  const outboxKey = (attemptId: string) => "import-event-recipe-" + attemptId;
  const outboxKeys: string[] = [];
  t.after(() => db.operationalState.deleteMany({ where: { key: { in: outboxKeys } } }));
  const readOutbox = (attemptId: string) =>
    db.operationalState.findUnique({ where: { key: outboxKey(attemptId) } });
  const drainAttempt = async (attemptId: string, send: Parameters<typeof drainImportEvents>[1]) => {
    const row = await readOutbox(attemptId);
    assert(row);
    const payload = row.payload as Prisma.JsonObject;
    assert.equal(payload.status, "pending");
    assert.equal(payload.attemptId, attemptId);
    assert.ok(
      typeof payload.notBefore === "string" && Number.isFinite(Date.parse(payload.notBefore)),
    );
    // CI shares this database with earlier suites. Select the intended row
    // without waiting for wall-clock eligibility or draining unrelated work.
    const first = new Date(0);
    await db.operationalState.update({
      where: { key: row.key },
      data: { updatedAt: first, payload: { ...payload, notBefore: first.toISOString() } },
    });
    const sent: DispatchEvent[] = [];
    const outcome = await drainImportEvents(
      db,
      async (event) => {
        sent.push(event);
        return send(event);
      },
      1,
    );
    for (const event of sent) {
      assert(event.kind === "recipe");
      assert.equal(event.attemptId, attemptId);
    }
    return { outcome, sent };
  };

  const run = async (body: string | null, onClaim?: () => Promise<void>) => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(Date.now() - 10_000) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    outboxKeys.push(outboxKey(claim.pin.attemptId));
    await onClaim?.();
    const context = { trigger: "MANUAL", sourceCommit } as const;
    const result = await runClaimedRecipe(db, claim, context, () => async (url) => {
      assert.equal(url, organizerTermsUrl);
      if (body === null) return new Response(null, { status: 404 });
      return new Response(body, { headers: { "content-type": "text/html" } });
    });
    assert.equal(
      await readOutbox(claim.pin.attemptId),
      null,
      "staging alone does not wake the receiver",
    );
    const completed = await executeDueRecipe(db, claim, context, () => async () => {
      assert.equal(body, null, "sealed terms must not be fetched again");
      return new Response(null, { status: 404 });
    });
    return { result, completed, attemptId: claim.pin.attemptId };
  };
  const drain = async (attemptId: string) => {
    const { outcome, sent } = await drainAttempt(attemptId, async () => {});
    assert.equal(outcome.failed, 0);
    const finished = await readOutbox(attemptId);
    assert(finished);
    assert.equal((finished.payload as Prisma.JsonObject).status, "done");
    return sent;
  };
  const drainReview = async ({ captureId }: { captureId: string }) => {
    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: captureId },
      select: { pinId: true },
    });
    assert(capture.pinId);
    return drain(capture.pinId);
  };
  const effects = () =>
    Promise.all([db.catalogPlaylistRefresh.count(), db.ingestionNotificationOutbox.count()]);
  const originalEffects = await effects();
  const olderRows = Array.from({ length: 11 }, () => {
    const repairId = createHash("sha256").update(randomUUID()).digest("hex");
    return {
      key: "import-event-" + repairId,
      updatedAt: lastSuccessAt,
      payload: {
        kind: "repair",
        repairId,
        status: "pending",
        notBefore: lastSuccessAt.toISOString(),
      },
    };
  });
  const olderWhere = { key: { in: olderRows.map(({ key }) => key) } };
  await db.operationalState.createMany({ data: olderRows });
  t.after(() => db.operationalState.deleteMany({ where: olderWhere }));
  const wrong = await run(organizerTermsHtml("2-3-4-5 July 2027"));
  assert(wrong.result.status === "blocked");
  assert.equal(wrong.result.reason, "recipeEditionDatesMismatch");
  assert.deepEqual(wrong.completed, { status: "failed", reason: "parser_error" });
  assert.deepEqual(
    (await db.festivalSource.findUniqueOrThrow({ where })).lastSuccessAt,
    lastSuccessAt,
  );
  assert.equal(
    await db.ingestionAttempt.count({ where: { recipeCaptureId: wrong.result.captureId } }),
    0,
  );
  assert.equal(await db.editionOrganizer.count({ where: { editionId: edition.id } }), 0);

  const failedDelivery = await drainAttempt(wrong.attemptId, async () => {
    throw new Error("simulate old receiver or transport outage");
  });
  assert.deepEqual(failedDelivery.outcome, { delivered: 0, failed: 1 });
  assert.equal(failedDelivery.sent.length, 1);
  const pending = await readOutbox(wrong.attemptId);
  const retry = pending?.payload as { status: string; notBefore: string };
  assert.equal(retry.status, "pending");
  assert.equal(pending?.leaseOwner, null);
  assert.ok(Date.parse(retry.notBefore) > Date.now());
  assert.equal(
    await db.operationalState.count({
      where: { ...olderWhere, payload: { path: ["status"], equals: "pending" } },
    }),
    olderRows.length,
  );
  let replacementAttemptId: string | undefined;
  const { outcome: race, sent: superseded } = await drainAttempt(wrong.attemptId, async (event) => {
    const replacement = await run(organizerTermsHtml("2-3-4-5 July 2027"), async () => {
      assert.deepEqual(await readiness(event), { ready: false, obsolete: false });
    });
    replacementAttemptId = replacement.attemptId;
    assert.deepEqual(await readiness(event), obsolete);
    return "obsolete";
  });
  assert.deepEqual(race, { delivered: 0, failed: 0 });
  assert.equal(superseded.length, 1);
  assert.equal(
    await db.operationalState.findUnique({
      where: { key: "import-dispatch-" + superseded[0].eventId },
    }),
    null,
    "an obsolete acknowledgement must not consume the failure episode receipt",
  );
  assert(replacementAttemptId);
  const [mismatch] = await drain(replacementAttemptId);
  assert(mismatch?.kind === "recipe");
  assert.equal(mismatch.notice, "recipeEditionDatesMismatch");
  assert.equal(mismatch.eventId, superseded[0].eventId);
  assert.notEqual(mismatch.attemptId, wrong.attemptId);
  assert.equal(await readiness(mismatch, false), 401);
  assert.deepEqual(await readiness(mismatch), ready);
  assert.deepEqual(await readiness({ ...mismatch, sourceId: "unrelated" }), obsolete);
  assert.deepEqual(await readiness({ ...mismatch, notice: "parser_error" }), obsolete);
  const nextClaim = await run(organizerTermsHtml("2-3-4-5 July 2027"));
  assert.notEqual(nextClaim.attemptId, wrong.attemptId);
  assert.deepEqual(await readiness(mismatch), obsolete);
  assert.deepEqual(
    await drain(nextClaim.attemptId),
    [],
    "same typed failure episode stays deduplicated",
  );
  const incomplete = await run(organizerTermsHtml("unknown dates"));
  assert.deepEqual(incomplete.completed, { status: "failed", reason: "parser_error" });
  const [parserFailure] = await drain(incomplete.attemptId);
  assert(parserFailure?.kind === "recipe");
  assert.equal(parserFailure.notice, "parser_error");
  const inaccessible = await run(null);
  assert.deepEqual(inaccessible.completed, { status: "failed", reason: "fetch_error" });
  const [fetchFailure] = await drain(inaccessible.attemptId);
  assert(fetchFailure?.kind === "recipe");
  assert.equal(fetchFailure.notice, "fetch_error");
  assert.deepEqual(await readiness(parserFailure), obsolete);

  async function review(name: string, body = organizerTermsHtml(undefined, name)) {
    const { result, completed } = await run(body);
    assert(result.status === "staged");
    assert.deepEqual(completed, { status: "reviewPending" });
    const key = { candidateId: result.candidateId, actorId: scope.actorId };
    const candidate = await inspectStagedRecipeReview(db, key);
    assert(candidate.status === "pendingMatch");
    assert.deepEqual(candidate.organizerInterval, proof);
    assert(!Object.hasOwn(candidate, "organizerEvidence"));
    const replay = await replayStoredRecipeCaptures(
      db,
      { id: result.captureId, actorId: scope.actorId },
      new Date().toISOString(),
    );
    assert(replay.status === "replayed" && replay.preview.observations.organizerName);
    assert(!Object.hasOwn(replay.preview.observations.organizerName, "excerpt"));
    const runRecord = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: result.captureId },
    });
    const manifest = readSealedRecipeManifest(runRecord.manifest, candidate.manifestSha256);
    assert(manifest && runRecord.pinId);
    return {
      intent: {
        ...key,
        captureId: result.captureId,
        manifestSha256: candidate.manifestSha256,
        name,
      },
      attemptPinId: runRecord.pinId,
      expiresAt: runRecord.expiresAt.toISOString(),
      evidence: {
        sourceUrl: organizerTermsUrl,
        observedAt: manifest.documents[0].observedAt,
        documentSha256: createHash("sha256").update(body).digest("hex"),
        location: {
          stepId: "terms",
          section: "document",
          valueLocation: "html:.row__inner > div > p",
          editionLocation: "html:head > title",
          observedYears: [2027],
        },
        interval: proof,
        excerpt: `ORGANISER refers to ${name} - Example Street - MECHELEN.`,
      },
    };
  }
  const { intent: first } = await review(organizerFixtureName);
  assert.deepEqual(await readiness(fetchFailure), obsolete);
  const [handoff] = await drainReview(first);
  assert(handoff?.kind === "recipe" && handoff.notice === "review");
  assert.equal(handoff.candidateId, first.candidateId);
  assert.deepEqual(await readiness(handoff), ready);
  assert.deepEqual(await readiness({ ...handoff, candidateId: "unrelated" }), obsolete);
  const sourceBefore = await db.festivalSource.findUniqueOrThrow({ where });
  for (const body of [
    { operation: "claim", sourceId: source.id, issueId: handoff.eventId },
    { operation: "repair_claim", repairId: pendingRepairId },
    {
      operation: "repair_configure",
      repairId: heldRepairId,
      leaseToken: heldRepair.leaseToken,
      expectedParserKey: "manual_review",
      followLinkPattern: null,
    },
    {
      operation: "repair_retarget",
      repairId: heldRepairId,
      leaseToken: heldRepair.leaseToken,
      commit: sourceCommit,
      decision: {
        action: "apply",
        reason: "Synthetic evidence for a legacy source retarget",
        source: { url: organizerTermsUrl, strategies: ["json_ld_event"], refreshPolicy: "weekly" },
        evidence: [
          {
            field: "source",
            url: organizerTermsUrl,
            checkedAt: new Date().toISOString(),
            contentHash: "a".repeat(64),
            excerpt: "Synthetic source evidence.",
          },
        ],
      },
    },
    {
      operation: "source_recheck",
      sourceId: source.id,
      editionId: edition.id,
      editionYear: 2027,
      sourceUrl: organizerTermsUrl,
      parserKey: "manual_review",
      commit: sourceCommit,
    },
  ])
    assert.equal((await post(body)).status, 409);
  assert.equal(
    (await post({ operation: "approveOrganizer", candidateId: first.candidateId })).status,
    400,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), sourceBefore);
  assert.equal(await db.editionOrganizer.count({ where: { editionId: edition.id } }), 0);
  assert.deepEqual(await effects(), originalEffects);
  const firstApproval = await approveRecipeOrganizer(db, first);
  assert(firstApproval.status === "approved" && firstApproval.publicationId);
  assert.deepEqual(await readiness(handoff), obsolete);
  assert.deepEqual(
    await inspectRecipeOrganizerEvent(db, { event: handoff, actorId: OPERATOR_ID }),
    {
      status: "blocked",
      reason: "decisionConflict",
    },
  );

  const ambiguous = await run(
    organizerTermsHtml().replace(
      "</main>",
      "<p>Organiser refers to Other Festivals SA/NV - Example Street.</p></main>",
    ),
  );
  assert(ambiguous.result.status === "blocked");
  assert.equal(ambiguous.result.reason, "incompleteCollection");
  assert.deepEqual(ambiguous.completed, { status: "failed", reason: "parser_error" });
  assert.equal(
    await db.ingestionAttempt.count({ where: { recipeCaptureId: ambiguous.result.captureId } }),
    0,
  );

  const changedName = "Changed Festivals SA/NV";
  const changedBody = organizerTermsHtml(undefined, changedName).replace(
    " - Example Street - MECHELEN.",
    " -  Example Street\n -  MECHELEN.",
  );
  const changedReview = await review(changedName, changedBody);
  const { intent: changed } = changedReview;
  const [changedEvent] = await drainReview(changed);
  assert(changedEvent?.kind === "recipe" && changedEvent.notice === "review");
  const { candidateId, actorId, ...intent } = changed;
  const inspectEvent = (event = changedEvent, actor = OPERATOR_ID) =>
    inspectRecipeOrganizerEvent(db, { event, actorId: actor });
  const approveEvent = (event = changedEvent, reviewIntent = intent) =>
    approveRecipeOrganizer(db, { ...reviewIntent, candidateId, actorId: OPERATOR_ID }, event);
  const responseProof = {
    editionId: edition.id,
    editionYear: 2027,
    revision: draftRevision,
    generation: 1,
    intent,
    organizerEvidence: changedReview.evidence,
  };
  const changedQueue = await readOutbox(changedEvent.attemptId);
  assert(changedQueue);
  const changedPayload = changedQueue.payload as Prisma.JsonObject;
  assert.equal(changedPayload.status, "done");
  assert.equal(typeof changedPayload.completedAt, "string");
  const tamperCompletion = (completedAt: string) =>
    db.operationalState.update({
      where: { key: changedQueue.key },
      data: { payload: { ...changedPayload, completedAt } },
    });
  const completion = changedPayload.completedAt;
  assert(typeof completion === "string");
  const alteredCompletion = new Date(Date.parse(completion) + 1).toISOString();
  await assert.rejects(async () => inspectEvent(changedEvent, actorId), /operator/);
  await assert.rejects(async () => approveRecipeOrganizer(db, changed, changedEvent), /operator/);
  assert.deepEqual(await inspectEvent(), { status: "ready", ...responseProof });
  for (const envelope of [
    { ...changedEvent, sourceId: "unrelated" },
    { ...changedEvent, attemptId: handoff.attemptId },
    { ...changedEvent, candidateId: handoff.candidateId },
    { ...changedEvent, eventId: handoff.eventId },
  ]) {
    assert.deepEqual(await inspectEvent(envelope), { status: "blocked", reason: "eventMismatch" });
    assert.deepEqual(await approveEvent(envelope), { status: "blocked", reason: "eventMismatch" });
  }
  for (const wrongIntent of [
    { ...intent, manifestSha256: "a".repeat(64) },
    { ...intent, captureId: first.captureId },
  ]) {
    assert.deepEqual(await approveEvent(changedEvent, wrongIntent), {
      status: "blocked",
      reason: "eventMismatch",
    });
  }
  assert.deepEqual(await approveEvent(changedEvent, { ...intent, name: organizerFixtureName }), {
    status: "blocked",
    reason: "intentMismatch",
  });
  await tamperCompletion(alteredCompletion);
  assert.deepEqual(await inspectEvent(), { status: "blocked", reason: "eventMismatch" });
  assert.deepEqual(await approveEvent(), { status: "blocked", reason: "eventMismatch" });
  await tamperCompletion(completion);
  const forged = { ...changed, excerpt: "An operator cannot substitute source evidence." };
  await assert.rejects(async () => approveRecipeOrganizer(db, forged), /Unrecognized key/);
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { endDate: new Date("2027-07-05") },
  });
  assert.deepEqual(await approveEvent(), {
    status: "blocked",
    reason: "catalogueChanged",
  });
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { endDate: new Date(dates.endDate) },
  });
  const baselineEdition = await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } });
  const eventApproval = await approveEvent();
  assert(eventApproval.status === "approved" && eventApproval.publicationId);
  assert("decisionSource" in eventApproval);
  const { decisionSource, ...approval } = eventApproval;
  assert.equal(decisionSource, "organizerEvent");
  assert.deepEqual(await approveEvent(), eventApproval);
  assert.deepEqual(await inspectEvent(), { ...eventApproval, ...responseProof });
  await tamperCompletion(alteredCompletion);
  assert.deepEqual(await inspectEvent(), { status: "blocked", reason: "decisionConflict" });
  assert.deepEqual(await approveEvent(), { status: "blocked", reason: "decisionConflict" });
  await tamperCompletion(completion);
  assert.notEqual(approval.publicationId, firstApproval.publicationId);
  assert.deepEqual(await approveRecipeOrganizer(db, changed), {
    status: "blocked",
    reason: "decisionConflict",
  });
  const canonical = await db.editionOrganizer.findUniqueOrThrow({
    where: { editionId: edition.id },
    include: { publication: true },
  });
  assert.equal(canonical.name, changedName);
  assert.equal(canonical.sourceUrl, organizerTermsUrl);
  assert.equal(canonical.publicationId, approval.publicationId);
  assert.equal(canonical.startDate.toISOString().slice(0, 10), dates.startDate);
  assert.equal(canonical.endDate.toISOString().slice(0, 10), dates.endDate);
  assert.deepEqual(canonical.publication.fields, ["organizer"]);
  const evidence = canonical.publication.evidence as { organizer: unknown };
  assert.deepEqual(evidence.organizer, changedReview.evidence);

  const unchangedReview = await review(changedName);
  const [unchangedEvent] = await drainReview(unchangedReview.intent);
  assert(unchangedEvent?.kind === "recipe" && unchangedEvent.notice === "review");
  const genericOperatorIntent = { ...unchangedReview.intent, actorId: OPERATOR_ID };
  const unchanged = await approveRecipeOrganizer(db, genericOperatorIntent);
  assert(unchanged.status === "approved" && unchanged.publicationId === null);
  assert.deepEqual(await approveRecipeOrganizer(db, genericOperatorIntent, unchangedEvent), {
    ...unchanged,
    decisionSource: "administrator",
  });
  for (const [{ intent, expiresAt, evidence: expected }, decision] of [
    [changedReview, approval],
    [unchangedReview, unchanged],
  ] as const) {
    const capture = { id: intent.captureId, actorId: scope.actorId };
    assert.equal((await purgeExpiredRecipeCaptureBodies(db, capture, expiresAt)).count, 1);
    assert.deepEqual(await replayStoredRecipeCaptures(db, capture, expiresAt), {
      status: "unavailable",
      reason: "expired",
    });
    const key = { candidateId: intent.candidateId, actorId: scope.actorId };
    await assert.rejects(
      inspectStagedRecipeReview(db, { ...key, actorId: user.id }),
      /administrator/,
    );
    const inspected = await inspectStagedRecipeReview(db, key);
    assert(inspected.status === "approved");
    assert.equal(inspected.auditId, decision.auditId);
    assert.equal(inspected.publicationId, decision.publicationId);
    assert.deepEqual(inspected.organizerEvidence, expected);
    assert.deepEqual(
      await approveRecipeOrganizer(db, { ...intent, actorId: OPERATOR_ID }),
      decision,
    );
  }
  assert.deepEqual(await inspectEvent(), { ...eventApproval, ...responseProof });
  const retainedLegacy = await inspectEvent(unchangedEvent);
  assert.equal(retainedLegacy.status, "approved");
  assert.equal(retainedLegacy.decisionSource, "administrator");
  assert.deepEqual(retainedLegacy.organizerEvidence, unchangedReview.evidence);

  const expected = unchangedReview.evidence;
  const inconsistentProofs = [
    { sourceUrl: "https://events.example/other-terms" },
    { documentSha256: "f".repeat(64) },
    { observedAt: new Date(Date.parse(expected.observedAt) - 1_000).toISOString() },
    { interval: { ...proof, startDate: "2027-07-02", endDate: "2027-07-05" } },
    { interval: { ...proof, startDate: dates.endDate, endDate: dates.startDate } },
    { interval: { ...proof, selector: "#other-dates" } },
    { location: { ...expected.location, valueLocation: "html:#other-organizer" } },
    { excerpt: "   " },
    { excerpt: expected.excerpt.replace(changedName, "Other Festivals SA/NV") },
  ];
  for (const inconsistent of inconsistentProofs) {
    const staged = await review(changedName);
    const { candidateId, actorId, ...intent } = staged.intent;
    // Insert through the normal receipt writer to represent a tolerated historical row
    // with an inconsistent supplement. The append-only triggers stay enabled.
    const decision = await db.$transaction((tx) =>
      recordRecipeApproval(tx, {
        candidateId,
        actorId,
        checkedAt: new Date().toISOString(),
        publicationId: null,
        action: organizerApprovalAction,
        metadata: {
          intent,
          attemptPinId: staged.attemptPinId,
          organizer: { ...staged.evidence, ...inconsistent },
        },
      }),
    );
    const capture = { id: intent.captureId, actorId };
    assert.equal((await purgeExpiredRecipeCaptureBodies(db, capture, staged.expiresAt)).count, 1);
    const inspected = await inspectStagedRecipeReview(db, { candidateId, actorId });
    assert(inspected.status === "approved");
    assert.equal(inspected.auditId, decision.auditId);
    assert(!Object.hasOwn(inspected, "organizerEvidence"), JSON.stringify(inconsistent));
    assert.deepEqual(await approveRecipeOrganizer(db, staged.intent), decision);
  }

  assert.deepEqual(
    await db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } }),
    baselineEdition,
  );
  assert.deepEqual(await effects(), originalEffects);
  const { intent: pendingRollback } = await review("Pending Rollback Fixture SA");
  const [rollbackEvent] = await drainReview(pendingRollback);
  assert(rollbackEvent?.kind === "recipe" && rollbackEvent.notice === "review");
  assert.deepEqual(await readiness(rollbackEvent), ready);
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    reason: "Rehearse legacy rollback with pending organizer review",
    target: null,
  });
  assert.deepEqual(await readiness(rollbackEvent), obsolete);
  assert.deepEqual(await inspectEvent(rollbackEvent), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });
  assert.deepEqual(await inspectEvent(), { ...eventApproval, ...responseProof });
  assert.deepEqual(await approveEvent(), eventApproval);
  await changeRecipeActivation(db, { ...activation, expectedGeneration: 2 });
  assert.deepEqual(
    await readiness(rollbackEvent),
    obsolete,
    "a new selection cannot revive an earlier attempt",
  );
});

test("exact organizer approval publishes once, then records an observed no-op without effects", async () => {
  const { source, scope, user, edition, makeBinding, makeRecipe } =
    await createFixture("approve-organizer");
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { startDate: new Date("2027-07-07"), endDate: new Date("2027-07-09") },
  });
  const organizerName = "Fixture Organizer";
  const recipe = makeRecipe(1, ".old");
  const [entry, organizerPage] = recipe.steps;
  const binding = makeBinding(1);
  await registerRecipeDraft(
    db,
    scope,
    { ...binding, documentPaths: [...binding.documentPaths, "/auxiliary"] },
    {
      ...recipe,
      steps: [
        entry,
        { ...organizerPage, fields: { organizerName: { kind: "html", selector: ".organizer" } } },
        {
          id: "auxiliary",
          access: { kind: "link", from: "page", selector: "#aux", targetPath: "/auxiliary" },
          format: "html",
          edition: { kind: "html", selector: "#year" },
          fields: {},
          required: false,
        },
      ],
    },
  );
  const advertised =
    '<h1 id="year">2027</h1><a id="lineup-link" href="/lineup">Terms</a>' +
    '<a id="aux" href="/auxiliary">More</a>';
  const terms = `<h1 id="year">2027</h1><p class="organizer">${organizerName}</p>`;
  const termsUrl = new URL("/lineup", source.url).href;
  const auxiliaryUrl = new URL("/auxiliary", source.url).href;
  const docs = [
    [source.url, advertised],
    [termsUrl, terms],
    [auxiliaryUrl, '<h1 id="year">2027</h1>'],
  ];
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise protected organizer review",
    target: {
      revision: 1,
      captures: docs.map(([url, body]) => ({
        url,
        body,
        format: "html",
        observedAt: "2026-12-01T10:00:00.000Z",
      })),
    },
  });
  const where = { id: source.id };
  const lastSuccessAt = new Date("2026-01-01");
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      lastSuccessAt,
    },
  });
  const stage = async (name = organizerName) => {
    // Advance only the disposable fixture's due timestamp, not the lease clock.
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(Date.now() - 10_000) } });
    const owner = randomUUID();
    const claim = await claimRecipeSourceLease(db, { ...scope, owner, ttlMs: 120_000 });
    assert(claim);
    const result = await runClaimedRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async (url) =>
        url === auxiliaryUrl
          ? new Response(null, { status: 502 })
          : new Response(
              Buffer.from(
                url === termsUrl
                  ? terms.replace(organizerName, name)
                  : docs.find(([known]) => known === url)![1],
              ),
            ),
    );
    assert(result.status === "staged");
    const { captureId, candidateId } = result;
    assert.deepEqual(
      await executeDueRecipe(db, claim, { trigger: "MANUAL", sourceCommit: "a".repeat(40) }, () => {
        assert.fail("staged partial evidence must not reacquire its failed optional page");
      }),
      { status: "partialReview", reason: "fetch_error" },
    );
    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: captureId },
    });
    return {
      candidateId,
      captureId,
      manifestSha256: capture.manifestSha256,
      actorId: scope.actorId,
      name,
    };
  };

  const input = await stage();
  const attempt = await db.ingestionAttempt.findUniqueOrThrow({
    where: { recipeCaptureId: input.captureId },
    include: { run: true },
  });
  assert.equal(attempt.status, "REVIEW", "independent evidence remains reviewable");
  assert.equal(attempt.error, "Recipe collection: fetch_error");
  const { status: runStatus, successful, failed, reviewRequired, startedAt, endedAt } = attempt.run;
  assert.deepEqual(
    { runStatus, successful, failed, reviewRequired },
    {
      runStatus: "PARTIAL",
      successful: 0,
      failed: 1,
      reviewRequired: 1,
    },
  );
  assert.deepEqual(startedAt, attempt.startedAt);
  assert.deepEqual(endedAt, attempt.endedAt);
  const key = { candidateId: input.candidateId, actorId: input.actorId };
  const pending = await inspectStagedRecipeReview(db, key);
  assert(pending.status === "pendingMatch");
  assert.deepEqual(
    pending.observationPreview.batch.steps.map(({ outcome }) => outcome),
    ["collected", "collected", "failed"],
  );
  assert.deepEqual(pending.acquisitionFailures, [
    { reason: "http", status: 502, stepId: "auxiliary" },
  ]);
  assert.equal(pending.collectionOutcome, "fetch_error");
  const jobs = () =>
    Promise.all([db.catalogPlaylistRefresh.count(), db.ingestionNotificationOutbox.count()]);
  const beforeJobs = await jobs();
  const status = await db.festivalSource.findUniqueOrThrow({ where });
  assert.deepEqual(status.lastSuccessAt, lastSuccessAt);
  await assert.rejects(approveRecipeOrganizer(db, { ...input, actorId: user.id }), /administrator/);
  assert.deepEqual(await approveRecipeOrganizer(db, { ...input, name: "Other organizer" }), {
    status: "blocked",
    reason: "intentMismatch",
  });
  assert.deepEqual(await approveRecipeOrganizer(db, { ...input, manifestSha256: "f".repeat(64) }), {
    status: "blocked",
    reason: "captureMismatch",
  });

  // Failure at the final audit write must roll back publication, canonical organizer and candidate.
  await db.$executeRawUnsafe(`
    CREATE FUNCTION fail_fixture_organizer_approval() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture organizer approval failure'; END; $$
  `);
  try {
    await db.$executeRawUnsafe(`
      CREATE TRIGGER fail_fixture_organizer_approval BEFORE INSERT ON "AdminAuditEntry"
      FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.approve-organizer')
      EXECUTE FUNCTION fail_fixture_organizer_approval()
    `);
    await assert.rejects(approveRecipeOrganizer(db, input), /fixture organizer approval failure/);
  } finally {
    await db.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS fail_fixture_organizer_approval ON "AdminAuditEntry"',
    );
    await db.$executeRawUnsafe("DROP FUNCTION fail_fixture_organizer_approval()");
  }
  assert.equal(await db.editionOrganizer.count({ where: { editionId: edition.id } }), 0);
  assert.equal(
    await db.catalogPublication.count({
      where: { sourceId: `recipe-review:${input.candidateId}` },
    }),
    0,
  );
  assert.equal((await inspectStagedRecipeReview(db, key)).status, "pendingMatch");
  const applied = await approveRecipeOrganizer(db, input);
  assert(applied.status === "approved" && applied.publicationId);
  assert.deepEqual(await approveRecipeOrganizer(db, input), applied);
  assert.deepEqual(await approveRecipeOrganizer(db, { ...input, name: "Different intent" }), {
    status: "blocked",
    reason: "decisionConflict",
  });
  const historicalShape = await inspectStagedRecipeReview(db, key);
  assert.equal(historicalShape.status, "approved");
  assert(!Object.hasOwn(historicalShape, "organizerEvidence"));
  const canonical = await db.editionOrganizer.findUniqueOrThrow({
    where: { editionId: edition.id },
    include: { publication: true },
  });
  assert.equal(canonical.publicationId, applied.publicationId);
  assert.equal(canonical.name, organizerName);
  assert.equal(canonical.sourceUrl, termsUrl);
  assert.deepEqual(canonical.publication.fields, ["organizer"]);
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), status);

  const repeated = await stage();
  const beforeNoOp = await db.festivalSource.findUniqueOrThrow({ where });
  const noOp = await approveRecipeOrganizer(db, repeated);
  assert(noOp.status === "approved");
  assert.equal(noOp.publicationId, null);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: noOp.auditId } });
  const receipt = audit.metadata as { organizer: { observedAt: string; documentSha256: string } };
  assert(Date.parse(receipt.organizer.observedAt) > Date.parse("2026-12-01T10:00:00.000Z"));
  assert.equal(receipt.organizer.documentSha256, canonical.contentHash);
  assert.deepEqual(await approveRecipeOrganizer(db, repeated), noOp);
  assert.deepEqual(await approveRecipeOrganizer(db, input), applied);
  assert.deepEqual(
    await db.editionOrganizer.findUniqueOrThrow({
      where: { editionId: edition.id },
      include: { publication: true },
    }),
    canonical,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), beforeNoOp);
  assert.deepEqual(await jobs(), beforeJobs);

  const pendingAgain = await stage();
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    reason: "Roll back after staging",
    target: null,
  });
  assert.deepEqual(await approveRecipeOrganizer(db, pendingAgain), {
    status: "blocked",
    reason: "attemptNotCurrent",
  });

  // Recovery is a new selection and independently reviewed publication, not
  // a rewrite of the historical publication or the candidate that was fenced.
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 2,
    reason: "Restore the validated recipe before staging a correction",
    target: {
      revision: 1,
      captures: docs.map(([url, body]) => ({
        url,
        body,
        format: "html",
        observedAt: "2026-12-01T10:00:00.000Z",
      })),
    },
  });
  const correctedName = "Corrected Fixture Organizer";
  const staleCorrection = await stage(correctedName);
  const newerArtist = await db.artist.create({
    data: {
      slug: "recipe-correction-independent-artist",
      name: "Independent Fixture Artist",
      identityState: "UNRESOLVED",
      genres: [],
      aliases: [],
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  const newerEntry = await db.lineupEntry.create({
    data: { editionId: edition.id, artistId: newerArtist.id, billing: "LINEUP", position: 0 },
  });
  assert.deepEqual(await approveRecipeOrganizer(db, staleCorrection), {
    status: "blocked",
    reason: "catalogueChanged",
  });
  const freshCorrection = await stage(correctedName);
  const corrected = await approveRecipeOrganizer(db, freshCorrection);
  assert(corrected.status === "approved" && corrected.publicationId);
  assert.notEqual(corrected.publicationId, applied.publicationId);
  const current = await db.editionOrganizer.findUniqueOrThrow({
    where: { editionId: edition.id },
    include: { publication: true },
  });
  assert.equal(current.name, correctedName);
  assert.equal(current.publicationId, corrected.publicationId);
  assert.deepEqual(current.publication.fields, ["organizer"]);
  assert.deepEqual(
    await db.catalogPublication.findUniqueOrThrow({
      where: { id: applied.publicationId },
    }),
    canonical.publication,
  );
  assert.deepEqual(await db.lineupEntry.findMany({ where: { editionId: edition.id } }), [
    newerEntry,
  ]);
  assert.deepEqual(await approveRecipeOrganizer(db, input), applied);
  assert.deepEqual(await approveRecipeOrganizer(db, freshCorrection), corrected);
  assert.deepEqual(await jobs(), beforeJobs);

  // Recover a lost correction response after a newer reviewed decision.
  const supersedingName = "Later Fixture Organizer";
  const superseding = await approveRecipeOrganizer(db, await stage(supersedingName));
  assert(superseding.status === "approved" && superseding.publicationId);
  assert.notEqual(superseding.publicationId, corrected.publicationId);
  const publicationCount = await db.catalogPublication.count();
  const auditCount = await db.adminAuditEntry.count();
  assert.deepEqual(await approveRecipeOrganizer(db, freshCorrection), corrected);
  assert.deepEqual(await approveRecipeOrganizer(db, input), applied);
  const readback = await db.editionOrganizer.findUniqueOrThrow({
    where: { editionId: edition.id },
  });
  assert.equal(readback.name, supersedingName);
  assert.equal(readback.publicationId, superseding.publicationId);
  assert.deepEqual(
    await db.catalogPublication.findUniqueOrThrow({ where: { id: corrected.publicationId } }),
    current.publication,
  );
  assert.equal(await db.catalogPublication.count(), publicationCount);
  assert.equal(await db.adminAuditEntry.count(), auditCount);
  assert.deepEqual(await db.lineupEntry.findMany({ where: { editionId: edition.id } }), [
    newerEntry,
  ]);
  assert.deepEqual(await jobs(), beforeJobs);
});

test("direct scoped lineup reviews unchanged and explicitly enabled additive rosters", async (t) => {
  const { edition, source, scope, user } = await createFixture("scoped-lineup-no-change");
  const sourceWhere = { id: source.id };
  const editionWhere = { id: edition.id };
  const interval = {
    startDate: "2027-08-20",
    endDate: "2027-08-22",
    cardCount: 2,
    selector: datedLineupFixtureRecipe.steps[0].lineupCardInterval.dateSelector,
  };
  t.after(() => db.festivalSource.update({ where: sourceWhere, data: { enabled: false } }));
  const artist = async (position: number, name: string, linked: boolean) =>
    db.artist.create({
      data: {
        slug: `scoped-lineup-fixture-${position}`,
        name,
        identityState: linked ? "LINKED" : "UNRESOLVED",
        genres: [],
        aliases: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        ...(linked && {
          identities: { create: { provider: "spotify", externalId: randomUUID() } },
        }),
      },
    });
  const unresolved = await artist(0, "Scoped Ordinary Unresolved Fixture", false);
  const linked = await artist(1, "Scoped Ordinary Linked Fixture", true);
  const extra = await artist(2, "Scoped Extra Linked Fixture", true);
  await db.artistWatch.create({
    data: { userId: user.id, artistId: extra.id, channel: "TELEGRAM" },
  });
  await db.lineupEntry.createMany({
    data: [unresolved, linked].map((row, position) => ({
      editionId: edition.id,
      artistId: row.id,
      position,
      billing: "LINEUP",
    })),
  });
  const readRoster = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id },
      orderBy: { position: "asc" },
    });
  const roster = await readRoster();
  const readEffects = async () => ({
    publications: await db.catalogPublication.count(),
    providerJobs: await db.catalogPlaylistRefresh.count(),
    notificationWork: await db.ingestionNotificationOutbox.count(),
    notifications: await db.notificationEvent.count(),
    identities: await db.artistIdentity.count(),
  });
  const effects = await readEffects();
  await db.festivalEdition.update({
    where: editionWhere,
    data: { startDate: new Date(interval.startDate), endDate: new Date(interval.endDate) },
  });
  await db.festivalSource.update({
    where: sourceWhere,
    data: {
      url: datedLineupFixtureUrl,
      parserKey: "manual_review",
      enabled: true,
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      fetchUrl: datedLineupFixtureUrl,
    },
  });
  const register = () =>
    registerRecipeDraft(db, scope, datedLineupFixtureBinding, datedLineupFixtureRecipe);
  await assert.rejects(register, /exact direct source without overrides/);
  await db.festivalSource.update({ where: sourceWhere, data: { fetchUrl: null } });
  await register();

  const unchangedBody = datedLineupFixtureHtml([unresolved, linked]);
  const evidence = (body: string, observedAt = new Date().toISOString()) => ({
    url: datedLineupFixtureUrl,
    format: "html" as const,
    observedAt,
    body,
  });
  const select = (body = unchangedBody) =>
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Exercise direct interval and exact unchanged roster",
      target: { revision: 1, captures: [evidence(body)] },
    });
  for (const [changed, restore] of [
    [{ startDate: new Date("2027-08-21") }, { startDate: new Date(interval.startDate) }],
    [{ endDate: new Date("2027-08-23") }, { endDate: new Date(interval.endDate) }],
    [{ endDate: null }, { endDate: new Date(interval.endDate) }],
  ] as const) {
    await db.festivalEdition.update({ where: editionWhere, data: changed });
    const sourceBefore = await db.festivalSource.findUniqueOrThrow({ where: sourceWhere });
    await assert.rejects(() => select(), /recipeEditionDates(?:Mismatch|Unproven)/);
    assert.deepEqual(
      await db.festivalSource.findUniqueOrThrow({ where: sourceWhere }),
      sourceBefore,
    );
    assert.equal(await pinActiveRecipe(db, source.id), null);
    await db.festivalEdition.update({ where: editionWhere, data: restore });
  }
  await assert.rejects(() =>
    select(unchangedBody.replace(datedLineupFixtureUrl, "https://foreign.example/")),
  );
  for (const [override, restore] of [
    [{ followLinkPattern: "/artists" }, { followLinkPattern: null }],
    [{ requestHeaders: { accept: "text/html" } }, { requestHeaders: Prisma.DbNull }],
  ] as const) {
    await db.festivalSource.update({ where: sourceWhere, data: override });
    await assert.rejects(() => select(), /exact direct source without overrides/);
    await db.festivalSource.update({ where: sourceWhere, data: restore });
  }
  const selected = await select();
  assert.equal(selected.generation, 1);
  const selectionAudit = await db.adminAuditEntry.findMany({
    where: { action: "importer.recipe.selection.changed", resourceKey: source.id },
  });
  assert.equal(selectionAudit.length, 1);
  assert.deepEqual((selectionAudit[0].afterValue as Prisma.JsonObject).lineupInterval, interval);

  const claim = async () => {
    await db.festivalSource.update({ where: sourceWhere, data: { nextRunAt: new Date(0) } });
    const value = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(value);
    return value;
  };
  const workerContext = { trigger: "MANUAL" as const, sourceCommit: "a".repeat(40) };
  const manual = await claim();
  const manualCapture = await storeRecipeCaptures(
    db,
    { ...scope, revision: 1 },
    [evidence(unchangedBody, manual.lease.updatedAt.toISOString())],
    { now: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() },
    { id: manual.pin.attemptId, owner: manual.lease.owner, updatedAt: manual.lease.updatedAt },
  );
  assert.deepEqual(
    await stageRecipeReview(db, {
      captureId: manualCapture.id,
      actorId: scope.actorId,
      sourceCommit: workerContext.sourceCommit,
    }),
    { status: "blocked", reason: "lineupAcquisitionUnproven" },
  );
  assert.equal(await releaseOwnedSourceLease(db, manual.lease), true);

  const request =
    (body: string): NonNullable<Parameters<typeof executeDueRecipe>[3]> =>
    () =>
    async (url) => {
      assert.equal(url, datedLineupFixtureUrl);
      return new Response(body, { headers: { "content-type": "text/html" } });
    };
  for (const [property, value] of [
    ["redirected", true],
    ["url", datedLineupFixtureUrl.slice(0, -1)],
  ] as const) {
    const active = await claim();
    const result = await executeDueRecipe(db, active, workerContext, () => async () => {
      const response = new Response(unchangedBody, { headers: { "content-type": "text/html" } });
      return Object.defineProperty(response, property, { value });
    });
    assert.deepEqual(result, { status: "failed", reason: "fetch_error" });
    assert.equal(await readRecipeImportEvent(db, active.pin.attemptId), null);
  }
  const incomplete = await claim();
  assert.deepEqual(
    await executeDueRecipe(
      db,
      incomplete,
      workerContext,
      request(unchangedBody.replace(/<h5>[^<]*<span>[^<]*<\/span><\/h5>/, "")),
    ),
    { status: "failed", reason: "parser_error" },
  );
  assert.equal(
    (await readRecipeImportEvent(db, incomplete.pin.attemptId))?.notice,
    "parser_error",
    "The third consecutive failure is reported",
  );
  const shifted = datedLineupFixtureHtml(
    [unresolved, linked].map(({ name }) => ({ name, date: "13 ● 14 ● 15 August" })),
  );
  const shiftedClaim = await claim();
  const drift = await runClaimedRecipe(db, shiftedClaim, workerContext, request(shifted));
  assert(drift.status === "blocked");
  assert.equal(drift.reason, "recipeEditionDatesMismatch");
  assert.deepEqual(
    await executeDueRecipe(db, shiftedClaim, workerContext, () => async () => {
      assert.fail("sealed drift must be classified without refetching");
    }),
    { status: "failed", reason: "parser_error" },
  );
  assert.equal(
    (await readRecipeImportEvent(db, shiftedClaim.pin.attemptId))?.notice,
    "parser_error",
  );
  const failed = await db.festivalSource.findUniqueOrThrow({ where: sourceWhere });
  assert.equal(failed.consecutiveFailures, 4);
  assert.equal(failed.lastError, "parser_error");
  assert.equal(failed.lastSuccessAt, null);
  const staleClaim = await claim();
  await db.festivalEdition.update({
    where: editionWhere,
    data: { endDate: new Date("2027-08-23") },
  });
  await assert.rejects(
    () => executeDueRecipe(db, staleClaim, workerContext, request(unchangedBody)),
    /staging is no longer applicable/,
  );
  await db.festivalEdition.update({
    where: editionWhere,
    data: { endDate: new Date(interval.endDate) },
  });
  const stale = await db.festivalSource.findUniqueOrThrow({ where: sourceWhere });
  assert.equal(stale.consecutiveFailures, failed.consecutiveFailures);
  assert.deepEqual(stale.lastAttemptAt, failed.lastAttemptAt);
  assert.equal(stale.lastSuccessAt, null);
  assert.equal(
    await db.ingestionAttempt.count({ where: { requestedUrl: datedLineupFixtureUrl } }),
    0,
  );

  const stage = async (body: string) => {
    const active = await claim();
    assert.deepEqual(await executeDueRecipe(db, active, workerContext, request(body)), {
      status: "reviewPending",
    });
    const capture = await db.importerRecipeCaptureRun.findFirstOrThrow({
      where: { pinId: active.pin.attemptId },
      include: { stagedAttempt: { include: { candidate: true } } },
    });
    const candidateId = capture.stagedAttempt?.candidate?.id;
    assert(candidateId);
    const event = await readRecipeImportEvent(db, active.pin.attemptId);
    if (active.pin.revision === 1) {
      assert.equal(event, null);
    } else {
      assert(event?.notice === "review");
      assert.equal(event.profile, "lineup");
      assert.equal(event.candidateId, candidateId);
      assert.equal(event.sourceId, scope.sourceId);
    }
    return {
      candidateId,
      captureId: capture.id,
      manifestSha256: capture.manifestSha256,
      actorId: scope.actorId,
    };
  };
  const intact = await stage(unchangedBody);
  const identities = await inspectRecipeLineupIdentities(db, scope.actorId, [linked.id, extra.id]);
  const reviewedArtist = ({ id, name }: { id: string; name: string }) => ({
    billingText: name,
    artistId: id,
    identitySha256: identities.find((identity) => identity.id === id)?.identitySha256 ?? null,
  });
  const intent = { ...intact, artists: [unresolved, linked].map(reviewedArtist) };
  assert.equal(intent.artists[0].identitySha256, null);
  assert(intent.artists[1].identitySha256);
  const inspection = await inspectStagedRecipeReview(db, intact);
  assert(inspection.status === "pendingMatch");
  assert.equal(inspection.reviewScope, "scopedLineupNoChange");
  assert.deepEqual(inspection.lineupInterval, interval);
  const completedSource = await db.festivalSource.findUniqueOrThrow({ where: sourceWhere });
  // Keep the ordinary completed-at fence intact so the direct binding check is exercised.
  await db.festivalSource.update({
    where: sourceWhere,
    data: { fetchUrl: datedLineupFixtureUrl, updatedAt: completedSource.updatedAt },
  });
  assert.deepEqual(await approveRecipeLineup(db, intent), {
    status: "blocked",
    reason: "lineupPageMismatch",
  });
  await db.festivalSource.update({
    where: sourceWhere,
    data: { fetchUrl: null, updatedAt: completedSource.updatedAt },
  });

  for (const [changed, restore] of [
    [{ startDate: new Date("2027-08-21") }, { startDate: new Date(interval.startDate) }],
    [{ endDate: new Date("2027-08-23") }, { endDate: new Date(interval.endDate) }],
  ] as const) {
    await db.festivalEdition.update({ where: editionWhere, data: changed });
    assert.deepEqual(await approveRecipeLineup(db, intent), {
      status: "blocked",
      reason: "recipeEditionDatesMismatch",
    });
    await db.festivalEdition.update({ where: editionWhere, data: restore });
  }
  await db.artist.update({ where: { id: extra.id }, data: { aliases: [unresolved.name] } });
  assert.deepEqual(await approveRecipeLineup(db, intent), {
    status: "blocked",
    reason: "rosterIdentityNotEstablished",
  });
  await db.artist.update({ where: { id: extra.id }, data: { aliases: [] } });
  const receipt = await approveRecipeLineup(db, intent);
  assert(receipt.status === "approved" && receipt.publicationId === null);
  assert.deepEqual(await approveRecipeLineup(db, intent), receipt);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.auditId } });
  assert.equal((audit.metadata as Prisma.JsonObject).reviewScope, "scopedLineupNoChange");
  assert.deepEqual((audit.metadata as Prisma.JsonObject).lineupInterval, interval);
  const unmatched = await stage(datedLineupFixtureHtml([unresolved, linked, extra]));
  assert.deepEqual(
    await approveRecipeLineup(db, {
      ...unmatched,
      artists: [unresolved, linked, extra].map(reviewedArtist),
    }),
    { status: "blocked", reason: "scopedLineupNoChangeRequired" },
  );
  assert.deepEqual(await readRoster(), roster);
  assert.deepEqual(await readEffects(), effects);

  // An immutable additive revision extends this same direct binding explicitly.
  await db.festivalEdition.update({
    where: editionWhere,
    data: { status: "PARTIAL", completeness: "PARTIAL" },
  });
  const alias = "Scoped Extra Card Alias";
  await db.artist.update({ where: { id: extra.id }, data: { aliases: [alias] } });
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  const festivalId = `${source.festivalSlug}:${edition.year}`;
  await db.notificationPreference.create({
    data: {
      userId: user.id,
      festivalId,
      eventType: "ARTIST_ADDED",
      channel: "EMAIL",
      frequency: "IMMEDIATE",
    },
  });
  const [step] = datedLineupFixtureRecipe.steps;
  const additiveRecipe = {
    ...datedLineupFixtureRecipe,
    revision: 2,
    steps: [
      { ...step, lineupCardInterval: { ...step.lineupCardInterval, reviewPolicy: "additive" } },
    ],
  };
  await registerRecipeDraft(
    db,
    scope,
    { ...datedLineupFixtureBinding, revision: 2 },
    additiveRecipe,
  );
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    reason: "Exercise the explicit additive review policy",
    target: { revision: 2, captures: [evidence(unchangedBody)] },
  });

  // An earlier source position for a new card must not shift existing catalogue positions.
  const interleaved = datedLineupFixtureHtml([{ name: alias }, unresolved, linked]);
  const pending = await stage(interleaved);
  const proof = await inspectRecipeLineupIdentities(db, scope.actorId, [linked.id, extra.id]);
  const selection = [
    {
      ...reviewedArtist(extra),
      billingText: alias,
      identitySha256: proof.find(({ id }) => id === extra.id)!.identitySha256,
    },
    reviewedArtist(unresolved),
    reviewedArtist(linked),
  ];
  const addition = { ...pending, artists: selection };
  const pendingInspection = await inspectStagedRecipeReview(db, pending);
  assert(pendingInspection.status === "pendingMatch");
  assert.equal(pendingInspection.reviewScope, "scopedLineupAdditions");
  assert.deepEqual(
    await approveRecipeLineup(db, {
      ...addition,
      artists: [{ ...selection[0], identitySha256: null }, ...selection.slice(1)],
    }),
    { status: "blocked", reason: "rosterIdentityNotEstablished" },
  );

  const previousClock = await db.festivalEdition.findUniqueOrThrow({
    where: editionWhere,
    select: { sourceUpdatedAt: true },
  });
  await db.$executeRaw`
    CREATE FUNCTION fail_fixture_scoped_addition_audit() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture scoped addition audit failure'; END; $$
  `;
  try {
    await db.$executeRaw`
      CREATE TRIGGER fail_fixture_scoped_addition_audit BEFORE INSERT ON "AdminAuditEntry"
      FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.approve-lineup')
      EXECUTE FUNCTION fail_fixture_scoped_addition_audit()
    `;
    await assert.rejects(
      approveRecipeLineup(db, addition),
      /fixture scoped addition audit failure/,
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_fixture_scoped_addition_audit ON "AdminAuditEntry"`;
    await db.$executeRaw`DROP FUNCTION fail_fixture_scoped_addition_audit()`;
  }
  assert.deepEqual(await readRoster(), roster);
  assert.deepEqual(await readEffects(), effects);
  assert.deepEqual(
    await db.festivalEdition.findUniqueOrThrow({
      where: editionWhere,
      select: { sourceUpdatedAt: true },
    }),
    previousClock,
  );

  const changed = await approveRecipeLineup(db, addition);
  assert(changed.status === "approved" && changed.publicationId);
  assert.deepEqual(await approveRecipeLineup(db, addition), changed);
  const changedRoster = await readRoster();
  assert.deepEqual(changedRoster.slice(0, 2), roster);
  assert.equal(changedRoster[2].artistId, extra.id);
  assert.equal(changedRoster[2].position, 2);
  assert.equal(changedRoster[2].billing, "LINEUP");
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: changed.publicationId },
    include: { playlistRefresh: true, notificationOutbox: true },
  });
  assert.deepEqual(publication.fields, ["lineup"]);
  assert.deepEqual(publication.affectedArtistIds, [extra.id]);
  assert.equal(publication.playlistRefresh?.status, "PENDING");
  assert.equal(publication.playlistRefresh?.attempts, 0);
  assert.equal(publication.notificationOutbox.length, 1);
  const [{ dedupeKey }] = publication.notificationOutbox;
  assert.equal(
    dedupeKey,
    `festival:${festivalId}:ARTIST_ADDED:${encodeURIComponent(extra.name.toLowerCase())}`,
  );
  const provenance = await db.editionProvenance.findFirstOrThrow({
    where: { editionId: edition.id, field: "lineup" },
  });
  const advanced = await db.festivalEdition.findUniqueOrThrow({
    where: editionWhere,
    select: { sourceUpdatedAt: true },
  });
  assert.deepEqual(advanced.sourceUpdatedAt, provenance.checkedAt);
  assert(advanced.sourceUpdatedAt > previousClock.sourceUpdatedAt);
  const artistEventKey = `artist-lineup:${festivalId}:${extra.id}`;
  assert.equal(await db.notificationEvent.count({ where: { dedupeKey: artistEventKey } }), 1);
  await drainIngestionNotificationOutbox(db);
  await drainIngestionNotificationOutbox(db);
  for (const key of [artistEventKey, dedupeKey]) {
    const deliveries = await db.notificationDelivery.findMany({
      where: { userId: user.id, event: { dedupeKey: key } },
    });
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].status, "PENDING");
  }
  const afterEffects = await readEffects();
  assert.deepEqual(afterEffects, {
    publications: effects.publications + 1,
    providerJobs: effects.providerJobs + 1,
    notificationWork: effects.notificationWork + 1,
    notifications: effects.notifications + 2,
    identities: effects.identities,
  });

  // The terminal order receipt survives body retention and an independent fresh worker claim.
  const purged = await db.importerRecipeCaptureBody.deleteMany({
    where: { runId: pending.captureId },
  });
  assert.equal(purged.count, 1);
  const fresh = await stage(interleaved);
  const freshIntent = { ...fresh, artists: selection };
  const acceptedEvidence = publication.evidence as Prisma.JsonObject;
  const order = acceptedEvidence.scopedLineupOrder as Prisma.JsonObject;
  assert.deepEqual(order.sourceOrder, [extra.id, unresolved.id, linked.id]);
  assert.deepEqual(order.canonicalOrder, [unresolved.id, linked.id, extra.id]);
  await assert.rejects(
    db.catalogPublication.update({
      where: { id: publication.id },
      data: { evidence: {} },
    }),
    /CatalogPublication is append-only/,
  );
  const repeated = await approveRecipeLineup(db, freshIntent);
  assert(repeated.status === "approved" && repeated.publicationId === null);
  assert.notEqual(repeated.auditId, changed.auditId);
  assert.deepEqual(await readRoster(), changedRoster);
  assert.deepEqual(await readEffects(), afterEffects);
  assert.deepEqual(
    await db.festivalEdition.findUniqueOrThrow({
      where: editionWhere,
      select: { sourceUpdatedAt: true },
    }),
    advanced,
  );

  // Even an appended scoped row is insufficient without its exact terminal audit.
  const unapproved = await stage(interleaved);
  await db.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: `recipe-review:${unapproved.candidateId}`,
      festivalSlug: source.festivalSlug,
      editionYear: edition.year,
      actorLabel: "administrator",
      fields: ["lineup"],
      createdAt: new Date(publication.createdAt.getTime() + 1),
      evidence: {
        ...acceptedEvidence,
        scopedLineupOrder: { ...order, sourceOrder: [unresolved.id, linked.id, extra.id] },
      } as Prisma.InputJsonObject,
    },
  });
  const tamperedEffects = await readEffects();
  assert.deepEqual(tamperedEffects, {
    ...afterEffects,
    publications: afterEffects.publications + 1,
  });
  assert.deepEqual(await approveRecipeLineup(db, { ...unapproved, artists: selection }), {
    status: "blocked",
    reason: "scopedLineupOrderEvidenceInvalid",
  });
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 2,
    reason: "Rehearse returning this fixture to the legacy parser",
    target: null,
  });
  assert.equal(await pinActiveRecipe(db, source.id), null);
  assert.deepEqual(await approveRecipeLineup(db, addition), changed);
  assert.deepEqual(await readRoster(), changedRoster);
  assert.deepEqual(await readEffects(), tamperedEffects);
});

test("sealed single-page lineup review appends only the exact approved existing artist IDs", async (t) => {
  const { edition, source, scope, user, makeBinding, makeRecipe } =
    await createFixture("approve-lineup");
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const artist = async (slug: string, name: string) =>
    db.artist.create({
      data: {
        slug,
        name,
        aliases: [],
        genres: [],
        identityState: "LINKED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identities: { create: { provider: "spotify", externalId: slug } },
      },
    });
  const featured = await artist("recipe-test-featured", "Featured Fixture");
  const regular = await artist("recipe-test-regular", "Existing Fixture");
  const cancelled = await artist("recipe-test-cancelled", "Cancelled Fixture");
  const added = await artist("recipe-test-append", "New Fixture");
  const second = await artist("recipe-test-second", "Earlier Alphabetic Fixture");
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { status: "CONFIRMED" },
  });
  await db.artistWatch.create({
    data: { userId: user.id, artistId: added.id, channel: "TELEGRAM" },
  });
  const events = () =>
    db.notificationEvent.findMany({
      where: { festivalId: `${source.festivalSlug}:${edition.year}` },
      orderBy: { dedupeKey: "asc" },
      include: { deliveries: { select: { userId: true, channel: true, status: true } } },
    });
  await db.lineupEntry.createMany({
    data: [
      { editionId: edition.id, artistId: featured.id, billing: "HEADLINER", position: 0 },
      { editionId: edition.id, artistId: regular.id, billing: "LINEUP", position: 4 },
      {
        editionId: edition.id,
        artistId: cancelled.id,
        billing: "LINEUP",
        position: 8,
        status: "CANCELLED",
      },
    ],
  });
  const roster = () =>
    db.lineupEntry.findMany({
      where: { editionId: edition.id },
      orderBy: [{ billing: "asc" }, { position: "asc" }],
    });
  const initialRoster = await roster();
  const editionWhere = { editionId: edition.id };
  const provenance = () => db.editionProvenance.findMany({ where: editionWhere });
  const unrelatedFacts = () =>
    db.festivalEdition.findUniqueOrThrow({
      where: { id: edition.id },
      select: { ticketStatus: true, ticketsUrl: true, sourceUpdatedAt: true, completeness: true },
    });
  const initialFacts = await unrelatedFacts();
  const base = makeRecipe(1, ".artist");
  const recipe = {
    ...base,
    steps: [{ ...base.steps[0], fields: { lineup: base.steps[1].fields.lineup } }],
  };
  const binding = { ...makeBinding(1), documentPaths: ["/edition"] };
  const body =
    '<h1 id="year">2027</h1><p class="artist">Featured Fixture</p>' +
    '<p class="artist">New Fixture</p><p class="artist">New Fixture</p>' +
    '<p class="artist">Earlier Alphabetic Fixture</p>' +
    '<section id="ticket-card"><h2>General admission</h2>' +
    '<p id="stock">available</p><a href="/tickets">Buy tickets</a></section>';
  await assert.rejects(
    registerRecipeDraft(db, scope, binding, {
      ...recipe,
      steps: recipe.steps.map((step) => ({
        ...step,
        fields: { ...step.fields, ticketStatus: { kind: "html", selector: "#stock" } },
      })),
    }),
    /Unrecognized key.*ticketStatus/,
  );
  await registerRecipeDraft(db, scope, binding, recipe);
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise protected lineup review",
    target: {
      revision: 1,
      captures: [{ url: source.url, body, format: "html", observedAt: "2026-12-01T10:00:00.000Z" }],
    },
  });
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  const stage = async () => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(Date.now() - 10_000) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await runClaimedRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async (url) => {
        assert.equal(url, source.url);
        return new Response(Buffer.from(body));
      },
    );
    assert(result.status === "staged");
    await executeDueRecipe(db, claim, { trigger: "MANUAL", sourceCommit: "a".repeat(40) }, () => {
      assert.fail("sealed lineup does not reacquire on completion");
    });
    const pending = await inspectStagedRecipeReview(db, {
      candidateId: result.candidateId,
      actorId: scope.actorId,
    });
    assert(pending.status === "pendingMatch");
    assert.equal(pending.observationPreview.review.length, 4);
    const step = pending.observationPreview.batch.steps[0];
    assert(step.outcome === "collected");
    return {
      observedAt: step.capture.observedAt,
      keys: {
        candidateId: result.candidateId,
        captureId: pending.captureId,
        manifestSha256: pending.manifestSha256,
      },
    };
  };
  const identity = async (id: string, billingText: string) => {
    const [found] = await inspectRecipeLineupIdentities(db, scope.actorId, [id]);
    assert(found);
    return { artistId: id, billingText, identitySha256: found.identitySha256 };
  };
  const artists = [
    await identity(featured.id, "Featured Fixture"),
    await identity(second.id, "Earlier Alphabetic Fixture"),
    await identity(added.id, "New Fixture"),
  ];
  const { observedAt, keys: pending } = await stage();
  const input = { ...pending, actorId: scope.actorId, artists };
  const preflight = await db.$transaction(
    (tx) => lockCompletedRecipeCandidate(tx, { ...pending, actorId: scope.actorId }),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
  assert.equal(preflight.status, "applicationMatch");
  if (preflight.status !== "applicationMatch")
    assert.fail("Expected the exact completed candidate");
  assert.deepEqual(
    preflight.observationPreview.batch.observations.map(({ kind }) => kind),
    ["artist", "artist", "artist", "artist"],
  );
  const planTickets = (keys: typeof pending, actorId = scope.actorId) =>
    db.$transaction((tx) => lockRecipeTicketPlan(tx, { ...keys, actorId }), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  await assert.rejects(planTickets(pending, user.id), /administrator/);
  assert.deepEqual(await planTickets({ ...pending, manifestSha256: "0".repeat(64) }), {
    status: "blocked",
    reason: "captureMismatch",
  });
  assert.deepEqual(await planTickets({ ...pending, candidateId: randomUUID() }), {
    status: "blocked",
    reason: "candidateNotPending",
  });
  assert.deepEqual(await planTickets(pending), {
    status: "blocked",
    reason: "ticketBaselineUnavailable",
  });
  const mixedIntent = { ...input, ticketStatus: "available", ticketsUrl: source.url };
  await assert.rejects(
    async () => approveRecipeLineup(db, mixedIntent),
    /Unrecognized keys?.*ticketStatus/,
  );
  assert.equal((await inspectStagedRecipeReview(db, input)).status, "pendingMatch");
  assert.deepEqual(await unrelatedFacts(), initialFacts);
  const health = await db.festivalSource.findUniqueOrThrow({ where });
  const jobs = () =>
    Promise.all([db.catalogPlaylistRefresh.count(), db.ingestionNotificationOutbox.count()]);
  const beforeJobs = await jobs();
  const blocked = (reason: string) => ({ status: "blocked", reason });
  await assert.rejects(inspectRecipeLineupIdentities(db, user.id, [added.id]), /administrator/);
  await assert.rejects(approveRecipeLineup(db, { ...input, actorId: user.id }), /administrator/);
  assert.deepEqual(
    await approveRecipeLineup(db, { ...input, artists: [artists[0]] }),
    blocked("intentMismatch"),
  );
  const wrongArtist = await identity(regular.id, "New Fixture");
  assert.deepEqual(
    await approveRecipeLineup(db, { ...input, artists: [artists[0], artists[1], wrongArtist] }),
    blocked("artistBillingConflict"),
  );
  const identityKey = { artistId_provider: { artistId: added.id, provider: "spotify" } };
  await db.artistIdentity.update({
    where: identityKey,
    data: { externalId: "recipe-test-append-changed" },
  });
  assert.deepEqual(await approveRecipeLineup(db, input), blocked("artistIdentityChanged"));
  await db.artistIdentity.update({ where: identityKey, data: { externalId: added.slug } });
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { finalLineupFingerprint: "locked" },
  });
  assert.deepEqual(await approveRecipeLineup(db, input), blocked("finalLineupRequiresReview"));
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { finalLineupFingerprint: null },
  });

  // Exercise the post-publication rollback using the disposable database only.
  await db.$executeRaw`
    CREATE FUNCTION fail_fixture_lineup_approval() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN RAISE EXCEPTION 'fixture lineup approval failure'; END; $$
  `;
  try {
    await db.$executeRaw`
      CREATE TRIGGER fail_fixture_lineup_approval BEFORE INSERT ON "AdminAuditEntry"
      FOR EACH ROW WHEN (NEW.action = 'ingestion.recipe.approve-lineup')
      EXECUTE FUNCTION fail_fixture_lineup_approval()
    `;
    await assert.rejects(approveRecipeLineup(db, input), /fixture lineup approval failure/);
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_fixture_lineup_approval ON "AdminAuditEntry"`;
    await db.$executeRaw`DROP FUNCTION fail_fixture_lineup_approval()`;
  }
  assert.deepEqual(await roster(), initialRoster);
  assert.deepEqual(await events(), []);
  assert.deepEqual(await provenance(), []);
  assert.equal(
    await db.catalogPublication.count({
      where: { sourceId: `recipe-review:${pending.candidateId}` },
    }),
    0,
  );

  await assert.rejects(async () => {
    await approveRecipeLineup(db, input);
    throw new Error("Fixture transport lost the committed approval response");
  }, /Fixture transport lost the committed approval response/);
  const committed = await inspectStagedRecipeReview(db, input);
  assert(committed.status === "approved" && committed.publicationId);
  const applied = {
    status: committed.status,
    auditId: committed.auditId,
    publicationId: committed.publicationId,
  };
  const after = await roster();
  assert.deepEqual(after.slice(0, initialRoster.length), initialRoster);
  assert.deepEqual(
    after.slice(initialRoster.length).map(({ artistId, billing, position, status }) => ({
      artistId,
      billing,
      position,
      status,
    })),
    [
      { artistId: added.id, billing: "LINEUP", position: 9, status: "ANNOUNCED" },
      { artistId: second.id, billing: "LINEUP", position: 10, status: "ANNOUNCED" },
    ],
  );
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: applied.publicationId },
  });
  assert.deepEqual(publication.fields, ["lineup"]);
  assert.equal(publication.lineupChanged, true);
  assert.deepEqual(publication.affectedArtistIds, [added.id, second.id].sort());
  const recordedProvenance = await provenance();
  assert.equal(recordedProvenance.length, 1);
  assert.equal(recordedProvenance[0].field, "lineup");
  assert.equal(recordedProvenance[0].url, source.url);
  assert.equal(recordedProvenance[0].checkedAt.toISOString(), observedAt);
  assert.deepEqual(await unrelatedFacts(), initialFacts);
  const recorded = await events();
  assert.equal(recorded.length, 2);
  for (const artistId of [added.id, second.id]) {
    const event = recorded.find(
      ({ dedupeKey }) =>
        dedupeKey === `artist-lineup:${source.festivalSlug}:${edition.year}:${artistId}`,
    );
    assert(event);
    assert.equal(event.type, "ARTIST_ADDED");
    assert.deepEqual(event.payload, {
      publicationId: publication.id,
      editionId: edition.id,
      artistId,
    });
    assert.deepEqual(
      event.deliveries,
      artistId === added.id ? [{ userId: user.id, channel: "TELEGRAM", status: "PENDING" }] : [],
    );
  }
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), health);

  const repeated = { ...input, ...(await stage()).keys };
  const noop = await approveRecipeLineup(db, repeated);
  assert(noop.status === "approved" && noop.publicationId === null);
  assert.deepEqual(await approveRecipeLineup(db, repeated), noop);
  assert.deepEqual(
    await approveRecipeLineup(db, { ...repeated, artists: [artists[0], artists[2], artists[1]] }),
    blocked("decisionConflict"),
  );
  assert.deepEqual(await roster(), after);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: noop.auditId } });
  const receipt = audit.metadata as { lineup: { evidence: { valueLocation: string } }[] };
  assert.equal(new Set(receipt.lineup.map(({ evidence }) => evidence.valueLocation)).size, 4);
  assert.deepEqual(await jobs(), beforeJobs);
  assert.deepEqual(await provenance(), recordedProvenance);

  const stale = { ...input, ...(await stage()).keys };
  const featuredRow = { editionId_artistId: { editionId: edition.id, artistId: featured.id } };
  await db.lineupEntry.update({ where: featuredRow, data: { position: 2 } });
  assert.deepEqual(await approveRecipeLineup(db, stale), blocked("catalogueChanged"));
  await db.lineupEntry.update({ where: featuredRow, data: { position: 0 } });
  await db.lineupEntry.update({
    where: { editionId_artistId: { editionId: edition.id, artistId: added.id } },
    data: { status: "CANCELLED" },
  });
  assert.deepEqual(await approveRecipeLineup(db, stale), blocked("catalogueChanged"));
  assert.deepEqual(
    await approveRecipeLineup(db, { ...input, ...(await stage()).keys }),
    blocked("cancelledArtist"),
  );

  // The committed response was not delivered to the caller. A selection rollback
  // must not erase the decision or turn an exact retry into a second publication.
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 1,
    reason: "Rehearse lost approval response followed by rollback",
    target: null,
  });
  const expiredCapture = { id: input.captureId, actorId: input.actorId };
  const { expiresAt } = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: input.captureId },
    select: { expiresAt: true },
  });
  assert.equal(
    (await purgeExpiredRecipeCaptureBodies(db, expiredCapture, expiresAt.toISOString())).count,
    1,
  );
  assert.deepEqual(await replayStoredRecipeCaptures(db, expiredCapture, expiresAt.toISOString()), {
    status: "unavailable",
    reason: "expired",
  });
  const afterRollback = await roster();
  assert.equal(afterRollback.find(({ artistId }) => artistId === added.id)?.status, "CANCELLED");
  assert.deepEqual(await approveRecipeLineup(db, input), applied);
  assert.equal((await inspectStagedRecipeReview(db, input)).status, "approved");
  assert.deepEqual(await roster(), afterRollback);
  assert.deepEqual(await events(), recorded);
  assert.deepEqual(await provenance(), recordedProvenance);
  assert.equal(
    await db.catalogPublication.count({
      where: { sourceId: `recipe-review:${pending.candidateId}` },
    }),
    1,
  );
  assert.equal(
    await db.adminAuditEntry.count({
      where: { action: "ingestion.recipe.approve-lineup", target: pending.candidateId },
    }),
    1,
  );
  assert.deepEqual(await jobs(), beforeJobs);
});

test("native due dispatch defers a paused origin, stages an exact attempt and backs off stale selection", async (t) => {
  await isolateDueSources(t);
  const { origin, source, scope, makeBinding, makeRecipe } = await createFixture("native-dispatch");
  const docs = lineupCaptures(origin, source.url);
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const selection = await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Exercise the native due dispatcher",
    target: { revision: 1, captures: docs },
  });
  const where = { id: source.id };
  const lastSuccessAt = new Date("2026-01-01");
  const failureStartedAt = new Date();
  const due = new Date(Date.now() - 10_000);
  await db.festivalSource.update({
    where,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      nextRunAt: due,
      lastSuccessAt,
      failureStartedAt,
      consecutiveFailures: 2,
      lastError: "fetch_error",
    },
  });
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const dbClock = () => db.festivalSource.findUniqueOrThrow({ where });
  const options = () => ({ owner: randomUUID(), now: new Date(), ttlMs: 120_000 });
  const before = await dbClock();
  const publications = await db.catalogPublication.count();
  const outbox = await db.ingestionNotificationOutbox.count();

  const busy = await createPostgresRecipeOriginBudget(db)(origin);
  assert("finish" in busy);
  try {
    const claim = await claimNextDueSource(db, options());
    assert(claim?.kind === "recipe");
    assert.deepEqual(
      await executeDueRecipe(db, claim, { trigger: "SCHEDULE", sourceCommit: "fixture" }, () => {
        return async () => {
          assert.fail("busy origin cannot acquire a document");
        };
      }),
      { status: "deferred", reason: "originBusy" },
    );
    assert((await dbClock()).nextRunAt! > new Date());
  } finally {
    await busy.finish();
  }
  const pause = await createPostgresRecipeOriginBudget(db)(origin);
  assert("finish" in pause);
  assert.equal(await pause.finish("600"), true);
  t.after(() => db.importerRecipeOriginBudget.deleteMany({ where: { origin } }));
  await db.festivalSource.update({ where, data: { nextRunAt: due } });

  const tmp = await mkdtemp(join(tmpdir(), "recipe-due-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const run = promisify(execFile);
  const cli = () =>
    run(process.execPath, [
      "scripts/ingest-festivals.mjs",
      "--db-due",
      "--publish",
      "--max-fetch-errors=0",
      `--output=${tmp}`,
    ]);
  assert.deepEqual(JSON.parse((await cli()).stdout), {
    status: "RECIPE_DEFERRED",
    dryRun: false,
    totalSources: 1,
    attempted: 0,
    processed: 0,
    published: 0,
    reviewRequired: 0,
    fetchErrors: 0,
    recipeOutcome: "deferred",
    recipeReason: "originPaused",
  });
  const audit = await run(process.execPath, [
    "scripts/report-db-due-run.mjs",
    join(tmp, "summary.json"),
  ]);
  assert.deepEqual(JSON.parse(audit.stdout), {
    attempted: 0,
    processed: 0,
    published: 0,
    reviewRequired: 0,
    fetchErrors: 0,
  });
  const deferred = await dbClock();
  const budget = await db.importerRecipeOriginBudget.findUniqueOrThrow({ where: { origin } });
  assert.equal(deferred.nextRunAt?.getTime(), Number(budget.retryAtMs));
  assert.equal(deferred.leaseOwner, null);
  assert.equal(deferred.reviewPinId, null);
  assert.equal(deferred.lastAttemptAt, before.lastAttemptAt);
  assert.deepEqual(deferred.lastSuccessAt, lastSuccessAt);
  assert.deepEqual(deferred.failureStartedAt, failureStartedAt);
  assert.equal(deferred.consecutiveFailures, 2);
  assert.equal(deferred.lastError, "fetch_error");
  assert.equal(await claimNextDueSource(db, options()), null);

  await db.importerRecipeOriginBudget.delete({ where: { origin } });
  await db.festivalSource.update({ where, data: { nextRunAt: due } });
  const claim = await claimNextDueSource(db, options());
  assert(claim?.kind === "recipe");
  const seen: string[] = [];
  assert.deepEqual(
    await executeDueRecipe(
      db,
      claim,
      { trigger: "SCHEDULE", sourceCommit: "fixture" },
      () => async (url) => {
        seen.push(url);
        const doc = docs.find((doc) => doc.url === url);
        assert(doc);
        return new Response(Buffer.from(doc.body));
      },
    ),
    { status: "reviewPending" },
  );
  assert.deepEqual(
    seen,
    docs.map((doc) => doc.url),
  );
  const complete = await dbClock();
  assert.equal(complete.leaseOwner, null);
  const attempt = await db.ingestionAttempt.findFirstOrThrow({
    where: { recipeCapture: { pinId: claim.pin.attemptId } },
    include: { run: true },
  });
  assert.equal(attempt.status, "REVIEW");
  assert.equal(attempt.error, null);
  const { status, successful, failed, reviewRequired } = attempt.run;
  assert.deepEqual(
    { status, successful, failed, reviewRequired },
    {
      status: "COMPLETED",
      successful: 1,
      failed: 0,
      reviewRequired: 1,
    },
  );
  assert.equal(complete.reviewPinId, claim.pin.attemptId);
  assert.equal(complete.consecutiveFailures, 0);
  assert.notDeepEqual(complete.lastSuccessAt, lastSuccessAt);
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.ingestionNotificationOutbox.count(), outbox);

  const editionBeforeFailure = await db.festivalEdition.findUniqueOrThrow({
    where: { id: scope.editionId },
  });
  for (const [reason, response] of [
    ["fetch_error", () => new Response(null, { status: 502 })],
    ["parser_error", () => new Response(Buffer.from('<h1 id="year">2026</h1>'))],
    [
      "parser_error",
      () =>
        new Response("<!doctype html><title>Verify your browser</title><p>Please wait</p>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ],
  ] as const) {
    await db.festivalSource.update({ where, data: { nextRunAt: due } });
    const retry = await claimNextDueSource(db, options());
    assert(retry?.kind === "recipe");
    assert.deepEqual(
      await executeDueRecipe(
        db,
        retry,
        { trigger: "SCHEDULE", sourceCommit: "fixture" },
        () => async () => response(),
      ),
      { status: "failed", reason },
    );
    const rejected = await dbClock();
    assert.equal(rejected.lastError, reason);
    assert.deepEqual(rejected.lastSuccessAt, complete.lastSuccessAt);
    assert.equal(rejected.reviewPinId, null);
    assert.deepEqual(
      await db.festivalEdition.findUniqueOrThrow({ where: { id: scope.editionId } }),
      editionBeforeFailure,
    );
    assert.equal(await db.catalogPublication.count(), publications);
    assert.equal(await db.ingestionNotificationOutbox.count(), outbox);
  }
  await db.festivalSource.update({ where, data: { consecutiveFailures: 0 } });

  await db.festivalSource.update({ where, data: { url: origin + "/edited", nextRunAt: due } });
  const peer = await createFixture("native-dispatch-peer");
  const peerWhere = { id: peer.source.id };
  await db.festivalSource.update({
    where: peerWhere,
    data: {
      enabled: true,
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      nextRunAt: new Date(),
    },
  });
  t.after(() => db.festivalSource.update({ where: peerWhere, data: { enabled: false } }));
  await assert.rejects(
    cli(),
    (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
      assert.equal(error.code, 2);
      assert.equal(JSON.parse(error.stdout ?? "{}").recipeReason, "selectionNotApplicable");
      assert.match(error.stderr ?? "", /^db_due_failure_stage=source_setup$/m);
      return true;
    },
  );
  const invalid = await dbClock();
  assert.equal(invalid.leaseOwner, null);
  assert.equal(invalid.reviewPinId, null);
  assert.deepEqual(invalid.lastSuccessAt, complete.lastSuccessAt);
  assert.equal(invalid.lastError, "pre_attempt_error");
  assert.equal(invalid.consecutiveFailures, 1);
  assert((invalid.nextRunAt?.getTime() ?? 0) > Date.now());
  assert.equal(await pinActiveRecipe(db, peer.source.id), null);
  assert.equal(
    (await db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId: source.id } }))
      .generation,
    selection.generation,
  );
  const next = await claimNextDueSource(db, options());
  assert(next?.kind === "legacy");
  assert.equal(next.lease.id, peer.source.id);
  assert.equal(await releaseOwnedSourceLease(db, next.lease), true);
});

test("an idle due invocation prunes only expired bodies in a bounded batch", async (t) => {
  await isolateDueSources(t);
  const { origin, source, scope, makeBinding, makeRecipe } =
    await createFixture("native-retention");
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  const key = { sourceId: source.id, revision: 1, actorId: scope.actorId };
  const nowMs = Date.now();
  const iso = (delta: number) => new Date(nowMs + delta).toISOString();
  const docs = lineupCaptures(origin, source.url).map((doc) => ({
    ...doc,
    observedAt: iso(-120_000),
  }));
  // Earlier fixtures may also contain expired bodies. Compare the entire queue
  // and ensure cleanup never touches any body with an unexpired manifest.
  const store = (expiresAt: string) =>
    storeRecipeCaptures(db, key, docs, { now: iso(-90_000), expiresAt });
  const retained = await store(iso(86_400_000));
  for (let i = 0; i < 17; i++) await store(iso(-45_000));
  const tmp = await mkdtemp(join(tmpdir(), "recipe-retention-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const cli = () =>
    promisify(execFile)(process.execPath, [
      "scripts/ingest-festivals.mjs",
      "--db-due",
      "--publish",
      `--output=${tmp}`,
    ]);
  const bodyCount = () => db.importerRecipeCaptureBody.count();
  const before = await bodyCount();
  const runs = await db.importerRecipeCaptureRun.count();
  const audit = await db.adminAuditEntry.count();
  assert.equal(JSON.parse((await cli()).stdout).status, "NO_DUE_SOURCES");
  assert.equal(await bodyCount(), before - 32);
  assert.equal(await db.importerRecipeCaptureRun.count(), runs);
  assert.equal(await db.adminAuditEntry.count(), audit);
  assert.equal(await db.importerRecipeCaptureBody.count({ where: { runId: retained.id } }), 2);
});

for (const name of ["required", "optional", "previously-staged"] as const) {
  const required = name === "required";
  test(`native dispatch reconciles a partial shared origin pause: ${name}`, async (t) => {
    const { origin, source, scope, makeBinding, makeRecipe } = await createFixture(`pause-${name}`);
    const recipe = makeRecipe(1, ".old");
    const [entry, linked] = recipe.steps;
    const docs = lineupCaptures(origin, source.url);
    docs[0].body += '<p class="old">First Artist</p>';
    await registerRecipeDraft(db, scope, makeBinding(1), {
      ...recipe,
      steps: [
        { ...entry, fields: { lineup: { kind: "html", selector: ".old" } } },
        { ...linked, fields: {}, required },
      ],
    });
    await changeRecipeActivation(db, {
      ...scope,
      expectedGeneration: 0,
      reason: "Exercise a shared pause between documents",
      target: { revision: 1, captures: docs },
    });
    const where = { id: source.id };
    const readSource = () => db.festivalSource.findUniqueOrThrow({ where });
    await db.festivalSource.update({
      where,
      data: {
        enabled: true,
        parserKey: "manual_review",
        cadenceSeconds: 86400,
        configurationBackfilledAt: new Date(),
        nextRunAt: new Date(Date.now() - 10_000),
        lastSuccessAt: new Date("2026-01-01"),
        lastAttemptAt: new Date("2026-01-02"),
        failureStartedAt: new Date("2026-01-02"),
        consecutiveFailures: 2,
        lastError: "fetch_error",
      },
    });
    t.after(async () => {
      await db.festivalSource.update({ where, data: { enabled: false } });
      await db.importerRecipeOriginBudget.deleteMany({ where: { origin } });
    });
    const before = await readSource();
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const input = { trigger: "SCHEDULE" as const, sourceCommit: "a".repeat(40) };
    const retryAt = Date.now() + 120_000;
    const requests: string[] = [];
    const transport = () => async (url: string) => {
      requests.push(url);
      assert.equal(url, docs[0].url);
      // Make the pause visible to the next claim without invalidating the current request's fence.
      await db.importerRecipeOriginBudget.update({
        where: { origin },
        data: { retryAtMs: BigInt(retryAt) },
      });
      return new Response(Buffer.from(docs[0].body));
    };
    let candidateId: string | undefined;
    if (!required) {
      // The capture transaction committed before the due worker acknowledged the lease.
      const first = await runClaimedRecipe(db, claim, input, transport);
      assert(first.status === "deferred" && "captureId" in first);
      if (name === "optional") {
        assert.deepEqual(
          await stageRecipeReview(db, {
            captureId: first.captureId,
            sourceCommit: input.sourceCommit,
            actorId: scope.actorId,
          }),
          { status: "blocked", reason: "acquisitionDeferred" },
        );
      }
      if (name === "previously-staged") {
        // Model the database left by the old worker after staging but before acknowledgment.
        const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
          where: { id: first.captureId },
        });
        const endedAt = new Date();
        const run = await db.ingestionRun.create({
          data: { ...input, schemaVersion: 1, totalSources: 1, endedAt },
        });
        const attempt = await db.ingestionAttempt.create({
          data: {
            runId: run.id,
            recipeCaptureId: capture.id,
            festivalSlug: source.festivalSlug,
            requestedUrl: source.url,
            startedAt: claim.lease.updatedAt,
            endedAt,
            durationMs: 0,
            parserVersions: { binding: 1, recipe: 1 },
            status: "REVIEW",
          },
        });
        const candidate = await db.ingestionCandidate.create({
          data: {
            runId: run.id,
            attemptId: attempt.id,
            festivalSlug: source.festivalSlug,
            schemaVersion: 1,
            sourceYear: source.editionYear,
            normalized: {},
            warnings: [],
            publishable: false,
          },
        });
        candidateId = candidate.id;
        await db.adminAuditEntry.create({
          data: {
            actorLabel: capture.recordedBy,
            action: "ingestion.recipe.stage",
            target: candidateId,
            metadata: {
              captureId: capture.id,
              attemptPinId: claim.pin.attemptId,
              manifestSha256: capture.manifestSha256,
            },
          },
        });
      }
    }
    const result = await executeDueRecipe(
      db,
      claim,
      input,
      required ? transport : () => assert.fail("sealed evidence must not reacquire"),
    );
    assert.deepEqual(
      result,
      candidateId
        ? { status: "partialReview", reason: "fetch_error" }
        : { status: "deferred", reason: "originPaused" },
    );
    assert.deepEqual(requests, [docs[0].url]);

    const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { pinId: claim.pin.attemptId },
    });
    const manifest = readSealedRecipeManifest(capture.manifest, capture.manifestSha256);
    assert.equal(manifest?.version, 2);
    assert.deepEqual(
      manifest.documents.map(({ url }) => url),
      [docs[0].url],
    );
    assert.deepEqual(manifest.acquisitionFailures, [
      { reason: "originPaused", stepId: "lineup", retryAt },
    ]);
    assert.equal(
      await db.ingestionAttempt.count({ where: { recipeCaptureId: capture.id } }),
      candidateId ? 1 : 0,
    );
    const after = await readSource();
    if (candidateId) {
      const review = await inspectStagedRecipeReview(db, { candidateId, actorId: scope.actorId });
      assert.equal(review.status, "pendingMatch");
      assert.equal(after.reviewPinId, claim.pin.attemptId);
      assert.equal(after.leaseOwner, null);
      assert.deepEqual(after.lastSuccessAt, before.lastSuccessAt);
      assert.equal(await db.adminAuditEntry.count({ where: { target: candidateId } }), 1);
      return;
    }
    for (const key of [
      "lastAttemptAt",
      "lastSuccessAt",
      "failureStartedAt",
      "consecutiveFailures",
      "lastError",
      "reviewPinId",
    ] as const) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.nextRunAt?.getTime(), retryAt);
    assert.equal(after.leaseOwner, null);
  });
}

test("dated cards allow roster proof but require linked proof for additions", async (t) => {
  const { source, edition, scope, makeBinding } = await createFixture("dated-cards-review");
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const makeArtist = (name: string, linked: boolean) =>
    db.artist.create({
      data: {
        slug: `dated-cards-${name.toLowerCase()}`,
        name,
        identityState: linked ? "LINKED" : "UNRESOLVED",
        genres: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        ...(linked && {
          identities: { create: { provider: "spotify", externalId: `dated-cards-${name}` } },
        }),
      },
    });
  const retained = await makeArtist("Retained", false);
  const added = await makeArtist("Added", true);
  await db.lineupEntry.create({
    data: { editionId: edition.id, artistId: retained.id, billing: "LINEUP", position: 4 },
  });
  const binding = { ...makeBinding(1), documentPaths: ["/edition"] };
  const draft = {
    version: 1,
    recipeId: "dated-card-fixture",
    revision: 1,
    steps: [
      {
        id: "page",
        access: { kind: "entry" },
        format: "html",
        edition: {
          kind: "html",
          selector: "head > title",
          datedTitle: { before: "Showcase ", dayCount: 3 },
        },
        fields: {
          lineup: {
            kind: "html",
            selector: ".card",
            cardProof: {
              container: "#grid",
              label: "span",
              link: "a",
              labelAttribute: "data-name",
              hrefPrefix: "/artists/",
              minCards: 1,
              maxCards: 3,
            },
          },
        },
      },
    ],
  };
  const card = (name: string) =>
    `<div class="card" data-name="${name.toLowerCase()}">` +
    `<a title="${name}" href="/artists/${name.toLowerCase()}/"></a>` +
    `<span>${name}</span></div>`;
  const page = (...names: string[]) =>
    '<title>Showcase 2027 - June 24-25-26</title><div id="grid">' +
    names.map(card).join("") +
    "</div>";
  const capture = {
    url: source.url,
    body: page(retained.name),
    format: "html" as const,
    observedAt: new Date().toISOString(),
  };
  await registerRecipeDraft(db, scope, binding, draft);
  const selection = await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    reason: "Test dated card lane",
    target: { revision: 1, captures: [capture] },
  });
  await db.festivalSource.update({
    where,
    data: {
      parserKey: "manual_review",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
    },
  });
  const run = async (body: string) => {
    await db.festivalSource.update({ where, data: { nextRunAt: new Date(Date.now() - 10_000) } });
    const claim = await claimRecipeSourceLease(db, {
      ...scope,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const result = await runClaimedRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => async (url) => {
        assert.equal(url, source.url);
        return new Response(Buffer.from(body));
      },
    );
    const completed = await executeDueRecipe(
      db,
      claim,
      { trigger: "MANUAL", sourceCommit: "a".repeat(40) },
      () => () => assert.fail("Stored response must not be reacquired"),
    );
    if (result.status !== "staged") return completed;
    assert.equal(completed.status, "reviewPending");
    const reviewed = await inspectStagedRecipeReview(db, {
      candidateId: result.candidateId,
      actorId: scope.actorId,
    });
    assert(reviewed.status === "pendingMatch");
    return {
      status: "pending" as const,
      candidateId: result.candidateId,
      captureId: reviewed.captureId,
      manifestSha256: reviewed.manifestSha256,
    };
  };
  assert.deepEqual(await run(page(retained.name).replace('title="Retained"', 'title="Conflict"')), {
    status: "failed",
    reason: "parser_error",
  });
  const noop = await run(page(retained.name));
  assert(noop.status === "pending");
  const { status: _noop, ...noChange } = noop;
  const existingProof = { artistId: retained.id, billingText: retained.name, identitySha256: null };
  const confirmation = { ...noChange, actorId: scope.actorId, artists: [existingProof] };
  const ambiguous = await makeArtist("Collision", false);
  await db.artist.update({ where: { id: ambiguous.id }, data: { aliases: [retained.name] } });
  assert.deepEqual(await approveRecipeLineup(db, confirmation), {
    status: "blocked",
    reason: "rosterIdentityNotEstablished",
  });
  await db.artist.update({ where: { id: ambiguous.id }, data: { aliases: [] } });
  await db.artist.update({ where: { id: retained.id }, data: { identityState: "AMBIGUOUS" } });
  assert.deepEqual(await approveRecipeLineup(db, confirmation), {
    status: "blocked",
    reason: "rosterIdentityNotEstablished",
  });
  await db.artist.update({ where: { id: retained.id }, data: { identityState: "UNRESOLVED" } });
  const accepted = await approveRecipeLineup(db, confirmation);
  assert(accepted.status === "approved" && accepted.publicationId === null);
  assert.deepEqual(await approveRecipeLineup(db, confirmation), accepted);
  const change = await run(page(retained.name, added.name));
  assert(change.status === "pending");
  const { status: _changed, ...candidate } = change;
  const input = { ...candidate, actorId: scope.actorId };
  const newcomer = { artistId: added.id, billingText: added.name };
  assert.deepEqual(
    await approveRecipeLineup(db, {
      ...input,
      artists: [existingProof, { ...newcomer, identitySha256: null }],
    }),
    { status: "blocked", reason: "rosterIdentityNotEstablished" },
  );
  const [proof] = await inspectRecipeLineupIdentities(db, scope.actorId, [added.id]);
  const published = await approveRecipeLineup(db, {
    ...input,
    artists: [existingProof, { ...newcomer, identitySha256: proof.identitySha256 }],
  });
  assert(published.status === "approved" && published.publicationId);
  const lineup = (await readRecipeCatalogueContext(db, edition.id)).lineup;
  assert.deepEqual(
    lineup.map(({ artistId, position }) => [artistId, position]),
    [
      [retained.id, 4],
      [added.id, 5],
    ],
  );
  const rollback = await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: selection.generation,
    reason: "Rehearse protected rollback",
    target: null,
  });
  assert.equal(rollback.generation, selection.generation + 1);
  assert.deepEqual((await readRecipeCatalogueContext(db, edition.id)).lineup, lineup);
});

async function seedCompletedScopedCandidate(
  t: TestContext,
  observation:
    | { ticketStatus: "UNKNOWN" | "AVAILABLE" }
    | { headliners: true; key?: string; existingIds?: string[]; existingLineup?: string[] },
) {
  const headliners = "headliners" in observation;
  const { edition, origin, source, scope, makeBinding, makeRecipe } = await createFixture(
    headliners
      ? (observation.key ?? "completed-headliner-evidence")
      : `completed-ticket-plan-${observation.ticketStatus.toLowerCase()}`,
  );
  const sourceWhere = { id: source.id };
  t.after(() => db.festivalSource.update({ where: sourceWhere, data: { enabled: false } }));

  const route = headliners ? "/featured" : "/passes";
  const revision = 1;
  const generation = 1;
  const binding = makeBinding(revision, route);
  const base = makeRecipe(revision, ".artist", route);
  const recipe = {
    ...base,
    steps: [
      headliners
        ? { ...base.steps[0], fields: { lineup: { kind: "html" as const, selector: ".regular" } } }
        : base.steps[0],
      {
        ...base.steps[1],
        section: headliners ? "#featured" : "#standard",
        fields: headliners
          ? { headliners: { kind: "html" as const, selector: ".artist" } }
          : {
              ordinaryAdmission: {
                productSelector: "h3",
                productLabel: "Standard pass",
                stockSelector: ".stock",
                availableText: "On sale",
                soldOutText: "Sold out",
              },
            },
      },
    ],
  };
  await assert.rejects(registerRecipeDraft(db, scope, binding, recipe), /offline parity only/);

  const observed = new Date(Date.now() - 10_000);
  const recordedAt = new Date();
  const expiresAt = new Date(recordedAt.getTime() + 600_000);
  const captures = [
    {
      url: source.url,
      body:
        `<h1 id="year">2027</h1><a id="lineup-link" href="${route}">Details</a>` +
        (headliners ? '<p class="regular">Ordinary Artist</p>' : ""),
    },
    {
      url: origin + route,
      body: headliners
        ? '<section id="featured"><h2 id="year">2027</h2>' +
          '<p class="artist">Featured Artist</p><p class="artist">Another Artist</p></section>'
        : '<section id="standard"><h2 id="year">2027</h2>' +
          '<h3>Standard pass</h3><p class="stock">On sale</p></section>',
    },
  ].map((page) => ({ ...page, format: "html" as const, observedAt: observed.toISOString() }));
  const { manifest, sha256 } = sealRecipeCaptures(
    binding,
    recipe,
    captures,
    expiresAt.toISOString(),
  );

  // Seed the completed read-side fixture directly on the disposable database.
  // The actual registration gate stays closed and no worker or transport runs.
  const seeded = await db.$transaction(
    async (tx) => {
      const sourceId = source.id;
      const pinId = randomUUID();
      await tx.importerRecipeDraft.create({
        data: { sourceId, revision, editionId: edition.id, binding, recipe },
      });
      await tx.importerRecipeActivation.create({ data: { sourceId, revision, generation } });
      if (!headliners)
        await tx.festivalEdition.update({
          where: { id: edition.id },
          data: {
            ticketStatus: observation.ticketStatus,
            ticketsUrl: origin + "/ticket-information",
          },
        });
      if (headliners && observation.existingIds?.length) {
        await tx.lineupEntry.createMany({
          data: observation.existingIds.map((artistId, position) => ({
            editionId: edition.id,
            artistId,
            billing: "HEADLINER",
            position,
          })),
        });
      }
      if (headliners && observation.existingLineup?.length) {
        await tx.lineupEntry.createMany({
          data: observation.existingLineup.map((artistId, position) => ({
            editionId: edition.id,
            artistId,
            billing: "LINEUP",
            position,
          })),
        });
      }
      await tx.recipeAttemptPin.create({
        data: {
          id: pinId,
          sourceId,
          revision,
          generation,
          claimedAt: observed,
          catalogueContext: await readRecipeCatalogueContext(tx, edition.id, headliners ? 3 : 4),
        },
      });
      const capture = await tx.importerRecipeCaptureRun.create({
        data: {
          sourceId,
          revision,
          pinId,
          recordedBy: scope.actorId,
          recordedAt,
          expiresAt,
          manifest,
          manifestSha256: sha256,
          bodies: {
            create: captures.map(({ body }, position) => ({ position, body: Buffer.from(body) })),
          },
        },
      });
      await tx.festivalSource.update({
        where: sourceWhere,
        data: {
          configurationBackfilledAt: observed,
          updatedAt: observed,
          lastAttemptAt: observed,
          nextRunAt: expiresAt,
          reviewPinId: pinId,
          enabled: true,
        },
      });
      const run = await tx.ingestionRun.create({
        data: {
          schemaVersion: 1,
          trigger: "MANUAL",
          sourceCommit: "a".repeat(40),
          endedAt: recordedAt,
        },
      });
      const attempt = await tx.ingestionAttempt.create({
        data: {
          runId: run.id,
          recipeCaptureId: capture.id,
          festivalSlug: source.festivalSlug,
          requestedUrl: source.url,
          startedAt: observed,
          endedAt: recordedAt,
          durationMs: 0,
          parserVersions: { binding: 1, recipe: 1 },
          status: "REVIEW",
        },
      });
      const candidate = await tx.ingestionCandidate.create({
        data: {
          runId: run.id,
          attemptId: attempt.id,
          festivalSlug: source.festivalSlug,
          schemaVersion: 1,
          sourceYear: edition.year,
          normalized: headliners
            ? { headliners: ["Unsealed Label"] }
            : { ticketStatus: "SOLD_OUT" },
          warnings: [],
          publishable: false,
        },
      });
      await tx.adminAuditEntry.create({
        data: {
          actorLabel: scope.actorId,
          action: "ingestion.recipe.stage",
          target: candidate.id,
          metadata: { captureId: capture.id, attemptPinId: pinId, manifestSha256: sha256 },
        },
      });
      return { candidate, capture, pinId };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  const snapshot = () =>
    Promise.all([
      db.festivalEdition.findUniqueOrThrow({ where: { id: edition.id } }),
      db.editionProvenance.findMany({ where: { editionId: edition.id } }),
      db.ingestionCandidate.findUniqueOrThrow({ where: { id: seeded.candidate.id } }),
      db.catalogPublication.count(),
      db.adminAuditEntry.count(),
      db.notificationEvent.count(),
      db.ingestionNotificationOutbox.count(),
      db.catalogPlaylistRefresh.count(),
    ]);
  const key = {
    candidateId: seeded.candidate.id,
    captureId: seeded.capture.id,
    manifestSha256: sha256,
    actorId: scope.actorId,
  };
  return { edition, origin, source, scope, route, observed, manifest, seeded, snapshot, key };
}

async function seedCompletedTicketCandidate(t: TestContext, ticketStatus: "UNKNOWN" | "AVAILABLE") {
  const fixture = await seedCompletedScopedCandidate(t, { ticketStatus });
  const plan = (intent?: unknown) =>
    db.$transaction((tx) => lockRecipeTicketPlan(tx, fixture.key, intent), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  return { ...fixture, plan };
}

test("completed headliner evidence pins the sealed labels and roster without writes", async (t) => {
  const { edition, origin, route, manifest, seeded, snapshot, key } =
    await seedCompletedScopedCandidate(t, { headliners: true });
  const plan = (intent?: unknown, request = key) =>
    db.$transaction((tx) => lockRecipeHeadlinerEvidence(tx, request, intent), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  const before = await snapshot();
  const result = await plan();
  assert(result.status === "planned");
  assert.deepEqual(result.proof.headliners.items, [
    { value: "Featured Artist", matchIndex: 0 },
    { value: "Another Artist", matchIndex: 1 },
  ]);
  assert.equal(result.proof.headliners.evidence.documentSha256, manifest.documents[1].sha256);
  assert.equal(result.proof.discovery?.targetUrl, origin + route);
  assert.equal(result.intent.pinId, seeded.pinId);
  assert.equal(result.intent.editionId, edition.id);
  const again = await plan(result.intent);
  assert.deepEqual({ ...again, checkedAt: result.checkedAt }, result);
  const blocked = (reason: string) => ({ status: "blocked", reason });
  assert.deepEqual(
    await plan({ ...result.intent, evidenceSha256: "0".repeat(64) }),
    blocked("intentMismatch"),
  );
  assert.deepEqual(
    await plan(undefined, { ...key, manifestSha256: "0".repeat(64) }),
    blocked("captureMismatch"),
  );
  assert.deepEqual(
    await plan(undefined, { ...key, candidateId: randomUUID() }),
    blocked("candidateNotPending"),
  );
  assert.deepEqual(await snapshot(), before);
  const artist = (slug: string, name: string) =>
    db.artist.create({
      data: {
        slug,
        name,
        genres: [],
        identityState: "LINKED",
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        identities: { create: { provider: "spotify", externalId: slug } },
      },
    });
  const featured = await artist("fixture-sealed-featured", "Featured Artist");
  const second = await artist("fixture-sealed-another", "Another Artist");
  const rows = await inspectRecipeLineupIdentities(db, key.actorId, [second.id, featured.id]);
  const artists = [second, featured].map(({ id, name }) => ({
    artistId: id,
    billingText: name,
    identitySha256: rows.find((row) => row.id === id)!.identitySha256,
  }));
  const mapped = (selection: unknown, evidenceIntent: unknown = result.intent) =>
    db.$transaction(
      (tx) => lockRecipeHeadlinerPlan(tx, key, { evidenceIntent, artists: selection }),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    );
  const mappedPlan = await mapped(artists);
  assert(mappedPlan.status === "additions");
  assert.deepEqual(mappedPlan.additions, [featured.id, second.id]);
  assert.deepEqual(mappedPlan.intent.artists, [...artists].reverse());
  assert.deepEqual(await mapped([...artists].reverse()), mappedPlan);
  assert.deepEqual(await mapped(artists.slice(1)), blocked("intentMismatch"));
  assert.deepEqual(await mapped(artists, null), blocked("intentMismatch"));
  assert.deepEqual(
    await mapped([artists[0], { ...artists[1], identitySha256: "0".repeat(64) }]),
    blocked("artistIdentityChanged"),
  );
  assert.deepEqual(
    await mapped(
      artists.map((entry, i) => ({ ...entry, billingText: artists[1 - i].billingText })),
    ),
    blocked("artistBillingConflict"),
  );
  await db.artist.update({ where: { id: featured.id }, data: { aliases: ["Ordinary Artist"] } });
  assert.deepEqual(await mapped(artists), blocked("artistIdentityChanged"));
  const [changed] = await inspectRecipeLineupIdentities(db, key.actorId, [featured.id]);
  assert.deepEqual(
    await mapped([artists[0], { ...artists[1], identitySha256: changed.identitySha256 }]),
    blocked("ambiguousHeadlinerBilling"),
  );
  await db.artist.update({ where: { id: featured.id }, data: { aliases: [] } });
  const regular = await artist("fixture-sealed-regular", "Ordinary Artist");
  const [regularIdentity] = await inspectRecipeLineupIdentities(db, key.actorId, [regular.id]);
  const regularSelection = {
    artistId: regular.id,
    billingText: regular.name,
    identitySha256: regularIdentity.identitySha256,
  };
  const full = (headliners = artists, lineup = [regularSelection]) =>
    db.$transaction(
      (tx) => lockRecipeRosterPlan(tx, key, { evidenceIntent: result.intent, headliners, lineup }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  const combined = await full();
  assert(combined.status === "planned");
  assert.deepEqual(combined.intent.headliners.additions, [featured.id, second.id]);
  assert.deepEqual(combined.intent.lineup.additions, [regular.id]);
  assert.equal(combined.proof.ordinaryLineup.evidence.documentSha256, manifest.documents[0].sha256);
  assert.equal(combined.proof.headliners.evidence.documentSha256, manifest.documents[1].sha256);
  assert.deepEqual(await full([...artists].reverse()), combined);
  assert.deepEqual(await full(artists, []), blocked("intentMismatch"));
  assert.deepEqual(
    await full(artists, [{ ...regularSelection, artistId: featured.id }]),
    blocked("ambiguousRosterBilling"),
  );
  assert.deepEqual(
    await full(artists, [{ ...regularSelection, identitySha256: "0".repeat(64) }]),
    blocked("artistIdentityChanged"),
  );
  await db.artist.update({ where: { id: regular.id }, data: { aliases: ["Featured Artist"] } });
  const [withAlias] = await inspectRecipeLineupIdentities(db, key.actorId, [regular.id]);
  assert.deepEqual(
    await full(artists, [{ ...regularSelection, identitySha256: withAlias.identitySha256 }]),
    blocked("artistBillingConflict"),
  );
  await db.artist.update({ where: { id: regular.id }, data: { aliases: [] } });
  const rollback = new Error("Roll back finality drift probe");
  await assert.rejects(
    db.$transaction(
      async (tx) => {
        await tx.festivalEdition.update({
          where: { id: edition.id },
          data: { finalLineupFingerprint: "a".repeat(64) },
        });
        assert.deepEqual(
          await lockRecipeHeadlinerEvidence(tx, key, result.intent),
          blocked("intentMismatch"),
        );
        const fresh = await lockRecipeHeadlinerEvidence(tx, key);
        assert(fresh.status === "planned");
        assert.deepEqual(
          await lockRecipeHeadlinerPlan(tx, key, { evidenceIntent: fresh.intent, artists }),
          blocked("finalLineupRequiresReview"),
        );
        throw rollback;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    (error) => error === rollback,
  );
  assert.deepEqual(await snapshot(), before);
});

for (const noChange of [false, true]) {
  const name = noChange ? "records a repeatable no-op" : "publishes exact additions atomically";
  test(`completed headliner approval ${name}`, async (t) => {
    const prefix = noChange ? "headliner-noop" : "headliner-add";
    const labels = ["Featured Artist", "Another Artist"];
    const artists = await Promise.all(
      labels.map((name, i) =>
        db.artist.create({
          data: {
            slug: `${prefix}-${i}`,
            name,
            genres: [],
            identityState: "LINKED",
            topTracks: [],
            recentSetlists: [],
            freshness: {},
            identities: { create: { provider: "spotify", externalId: `${prefix}-${i}` } },
          },
        }),
      ),
    );
    const ids = artists.map(({ id }) => id);
    const { edition, origin, route, key, snapshot } = await seedCompletedScopedCandidate(t, {
      headliners: true,
      key: prefix,
      existingIds: noChange ? ids : [ids[1]],
    });
    const selections = await inspectRecipeLineupIdentities(db, key.actorId, ids);
    const plan = await db.$transaction(
      async (tx) => {
        const evidence = await lockRecipeHeadlinerEvidence(tx, key);
        assert(evidence.status === "planned");
        return lockRecipeHeadlinerPlan(tx, key, {
          evidenceIntent: evidence.intent,
          artists: selections.map(({ id, name, identitySha256 }) => ({
            artistId: id,
            billingText: name,
            identitySha256,
          })),
        });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    assert(plan.status !== "blocked");
    assert.deepEqual(plan.additions, noChange ? [] : ids.slice(0, 1));
    const readRoster = () => readRecipeCatalogueContext(db, edition.id);
    const before = await snapshot();
    const roster = await readRoster();
    const approve = (intent: unknown = plan.intent) =>
      approveRecipeHeadlinerAdditions(db, key.actorId, intent);
    if (!noChange) {
      const nonadmin = await db.user.create({ data: { email: "headliner-viewer@example.test" } });
      await assert.rejects(
        approveRecipeHeadlinerAdditions(db, nonadmin.id, plan.intent),
        /administrator/,
      );
      assert.deepEqual(await approve({ ...plan.intent, additions: [] }), {
        status: "blocked",
        reason: "intentMismatch",
      });
      await db.$executeRaw`
        ALTER TABLE "AdminAuditEntry" ADD CONSTRAINT fixture_reject_headliner_receipt
        CHECK (action <> 'ingestion.recipe.approve-headliner-additions') NOT VALID
      `;
      try {
        await assert.rejects(approve(), /fixture_reject_headliner_receipt/);
        assert.deepEqual(await snapshot(), before);
        assert.deepEqual(await readRoster(), roster);
      } finally {
        await db.$executeRaw`
          ALTER TABLE "AdminAuditEntry" DROP CONSTRAINT fixture_reject_headliner_receipt
        `;
      }
    }
    const approvals = noChange ? await Promise.allSettled([approve(), approve()]) : [];
    const result = await approve();
    assert(result.status === "approved");
    for (const attempt of approvals) {
      if (attempt.status === "fulfilled") assert.deepEqual(attempt.value, result);
      else
        assert.equal(isPrismaSerializationConflict(attempt.reason), true, String(attempt.reason));
    }
    const after = await snapshot();
    const receipts = await db.adminAuditEntry.findMany({
      where: { action: recipeHeadlinerApprovalAction, target: key.candidateId },
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].id, result.auditId);
    assert.deepEqual(receipts[0].metadata, {
      version: 1,
      intent: plan.intent,
      publicationId: result.publicationId,
    });
    assert.deepEqual(await approve(), result);
    assert.deepEqual(
      await approve({ ...plan.intent, artists: [...plan.intent.artists].reverse() }),
      {
        status: "blocked",
        reason: "decisionConflict",
      },
    );
    assert.deepEqual(await snapshot(), after);
    assert.deepEqual(after[2], before[2]);
    assert.deepEqual(after.slice(5), before.slice(5));
    assert.equal(after[4], before[4] + 1);
    if (noChange) {
      assert.equal(result.publicationId, null);
      assert.deepEqual(after.slice(0, 4), before.slice(0, 4));
      assert.deepEqual(await readRoster(), roster);
    } else {
      assert(result.publicationId);
      const publication = await db.catalogPublication.findUniqueOrThrow({
        where: { id: result.publicationId },
      });
      assert.deepEqual(publication.fields, ["headliners"]);
      assert.deepEqual(publication.affectedArtistIds, plan.additions);
      const added = (await readRoster()).lineup;
      assert.deepEqual(added.slice(0, 1), roster.lineup);
      assert.equal(added[1].artistId, ids[0]);
      assert.equal(added[1].billing, "HEADLINER");
      assert.equal(added[1].position, 1);
      assert.equal(after[1].length, 1);
      assert.equal(after[1][0].field, "headliners");
      assert.equal(after[1][0].url, origin + route);
      assert.equal(after[3], before[3] + 1);
    }
  });
}

for (const noChange of [false, true]) {
  const name = noChange ? "records only a receipt" : "publishes both groups or rolls both back";
  test(`combined sealed roster approval ${name}`, async (t) => {
    const prefix = noChange ? "roster-noop" : "roster-add";
    const labels = ["Featured Artist", "Another Artist", "Ordinary Artist"];
    const [featured, second, ordinary] = await Promise.all(
      labels.map((name, i) =>
        db.artist.create({
          data: {
            slug: `${prefix}-${i}`,
            name,
            genres: [],
            identityState: "LINKED",
            topTracks: [],
            recentSetlists: [],
            freshness: {},
            identities: { create: { provider: "spotify", externalId: `${prefix}-${i}` } },
          },
        }),
      ),
    );
    const ids = [featured.id, second.id, ordinary.id];
    const { edition, origin, route, key, snapshot, source } = await seedCompletedScopedCandidate(
      t,
      {
        headliners: true,
        key: prefix,
        existingIds: noChange ? ids.slice(0, 2) : [second.id],
        existingLineup: noChange ? [ordinary.id] : [],
      },
    );
    const selections = await inspectRecipeLineupIdentities(db, key.actorId, ids);
    const artists = selections.map(({ id, name, identitySha256 }) => ({
      artistId: id,
      billingText: name,
      identitySha256,
    }));
    const headliners = artists.filter(({ artistId }) => artistId !== ordinary.id);
    const lineup = artists.filter(({ artistId }) => artistId === ordinary.id);
    const [plan, partial] = await db.$transaction(
      async (tx) => {
        const evidence = await lockRecipeHeadlinerEvidence(tx, key);
        assert(evidence.status === "planned");
        const evidenceIntent = evidence.intent;
        return [
          await lockRecipeRosterPlan(tx, key, { evidenceIntent, headliners, lineup }),
          await lockRecipeHeadlinerPlan(tx, key, { evidenceIntent, artists: headliners }),
        ] as const;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    assert(plan.status === "planned" && partial.status !== "blocked");
    const approve = (intent: unknown = plan.intent) =>
      approveRecipeRosterAdditions(db, key.actorId, intent);
    const roster = () => readRecipeCatalogueContext(db, edition.id);
    const before = await snapshot();
    const beforeRoster = await roster();
    const blocked = (reason: string) => ({ status: "blocked", reason });
    assert.deepEqual(
      await approve({ ...plan.intent, proofSha256: "0".repeat(64) }),
      blocked("intentMismatch"),
    );
    if (!noChange) {
      await db.$executeRaw`
        ALTER TABLE "AdminAuditEntry" ADD CONSTRAINT fixture_reject_roster_receipt
        CHECK (action <> 'ingestion.recipe.approve-roster-additions') NOT VALID
      `;
      try {
        await assert.rejects(approve(), /fixture_reject_roster_receipt/);
        assert.deepEqual(await snapshot(), before);
        assert.deepEqual(await roster(), beforeRoster);
      } finally {
        await db.$executeRaw`ALTER TABLE "AdminAuditEntry" DROP CONSTRAINT fixture_reject_roster_receipt`;
      }
    }
    const result = await approve();
    assert(result.status === "approved");
    const after = await snapshot();
    assert.deepEqual(await approve(), result);
    assert.deepEqual(
      await approve({ ...plan.intent, proofSha256: "0".repeat(64) }),
      blocked("decisionConflict"),
    );
    assert.deepEqual(
      await approveRecipeHeadlinerAdditions(db, key.actorId, partial.intent),
      blocked("decisionConflict"),
    );
    assert.deepEqual(await snapshot(), after);
    const receipts = await db.adminAuditEntry.findMany({
      where: { action: recipeRosterApprovalAction, target: key.candidateId },
    });
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].id, result.auditId);
    assert.deepEqual(after[2], before[2]);
    assert.deepEqual(after.slice(5), before.slice(5));
    assert.equal(after[4], before[4] + 1);
    if (noChange) {
      assert.equal(result.publicationId, null);
      assert.deepEqual(after.slice(0, 4), before.slice(0, 4));
      assert.deepEqual(await roster(), beforeRoster);
    } else {
      assert(result.publicationId);
      const publication = await db.catalogPublication.findUniqueOrThrow({
        where: { id: result.publicationId },
      });
      assert.deepEqual(publication.fields, ["headliners", "lineup"]);
      assert.deepEqual(publication.affectedArtistIds, [featured.id, ordinary.id].sort());
      assert.equal(after[3], before[3] + 1);
      const updated = (await roster()).lineup;
      assert.deepEqual(
        updated.filter(({ artistId }) => artistId === second.id),
        beforeRoster.lineup,
      );
      for (const [artistId, billing, position] of [
        [featured.id, "HEADLINER", 1],
        [ordinary.id, "LINEUP", 0],
      ] as const) {
        const row = updated.find((entry) => entry.artistId === artistId);
        assert(row);
        assert.deepEqual([row.billing, row.position], [billing, position]);
      }
      assert.deepEqual(after[1].map(({ field, url }) => [field, url]).sort(), [
        ["headliners", origin + route],
        ["lineup", source.url],
      ]);
    }
  });
}

test("exact completed v4 candidate plans without writes and approves status atomically", async (t) => {
  const { edition, origin, source, scope, route, observed, manifest, seeded, snapshot, plan } =
    await seedCompletedTicketCandidate(t, "UNKNOWN");
  const before = await snapshot();
  const result = await plan();
  assert(result.status === "planned");
  assert.equal(result.before, "UNKNOWN");
  assert.equal(result.after, "AVAILABLE"); // From sealed bytes, not the contradiction in candidate JSON.
  assert.equal(result.changed, true);
  assert.equal(result.intent.pinId, seeded.pinId);
  assert.equal(result.intent.candidateId, seeded.candidate.id);
  assert.equal(result.proof.discovery?.targetUrl, origin + route);
  assert.equal(result.proof.stock.evidence.documentSha256, manifest.documents[1].sha256);
  const repeat = await plan(result.intent);
  assert(repeat.status === "planned");
  assert.deepEqual({ ...repeat, checkedAt: result.checkedAt }, result);
  assert.deepEqual(await plan({ ...result.intent, pinId: randomUUID() }), {
    status: "blocked",
    reason: "intentMismatch",
  });
  assert.deepEqual(await snapshot(), before);
  const drift = await db.editionProvenance.create({
    data: {
      editionId: edition.id,
      field: "ticketStatus",
      url: source.url,
      checkedAt: observed,
      note: "Drift",
    },
  });
  assert.deepEqual(await plan(result.intent), { status: "blocked", reason: "catalogueChanged" });
  const approve = (intent: unknown = result.intent) =>
    approveRecipeTicketStatus(db, scope.actorId, intent);
  assert.deepEqual(await approve(), { status: "blocked", reason: "catalogueChanged" });
  await db.editionProvenance.delete({ where: { id: drift.id } });

  await db.$executeRaw`
    ALTER TABLE "AdminAuditEntry" ADD CONSTRAINT fixture_reject_ticket_receipt
    CHECK (action <> 'ingestion.recipe.approve-ticket-status') NOT VALID
  `;
  try {
    await assert.rejects(approve(), /fixture_reject_ticket_receipt/);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await db.$executeRaw`ALTER TABLE "AdminAuditEntry" DROP CONSTRAINT fixture_reject_ticket_receipt`;
  }

  const approved = await approve();
  assert(approved.status === "approved" && approved.publicationId);
  const postApproval = await snapshot();
  const [updated, provenance, candidate, publications, audits, events, outbox, refresh] =
    postApproval;
  assert.equal(updated.ticketStatus, "AVAILABLE");
  assert.equal(updated.ticketsUrl, before[0].ticketsUrl);
  assert.equal(updated.sourceUpdatedAt.toISOString(), observed.toISOString());
  assert.equal(provenance.length, 1);
  assert.equal(provenance[0].field, "ticketStatus");
  assert.equal(provenance[0].url, origin + route);
  assert.deepEqual(candidate, seeded.candidate);
  assert.equal(publications, before[3] + 1);
  assert.equal(audits, before[4] + 1);
  assert.deepEqual([events, outbox, refresh], before.slice(5));
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: approved.publicationId },
  });
  assert.deepEqual(publication.fields, ["ticketStatus"]);
  const receipt = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: approved.auditId } });
  assert.equal(receipt.action, recipeTicketApprovalAction);
  assert.deepEqual(receipt.metadata, {
    version: 1,
    intent: result.intent,
    changed: true,
    publicationId: approved.publicationId,
  });
  assert.deepEqual(await approve(), approved);
  assert.deepEqual(await approve({ ...result.intent, pinId: randomUUID() }), {
    status: "blocked",
    reason: "decisionConflict",
  });
  assert.deepEqual(await snapshot(), postApproval);
});

test("concurrent unchanged ticket approvals record one receipt and no catalogue effects", async (t) => {
  const { scope, seeded, snapshot, plan } = await seedCompletedTicketCandidate(t, "AVAILABLE");
  const baseline = await snapshot();
  const proposed = await plan();
  assert(proposed.status === "planned");
  assert.equal(proposed.changed, false);
  assert.equal(proposed.before, "AVAILABLE");
  assert.equal(proposed.after, "AVAILABLE");
  const approve = () => approveRecipeTicketStatus(db, scope.actorId, proposed.intent);

  const attempts = await Promise.allSettled([approve(), approve()]);
  const replay = await approve();
  assert(replay.status === "approved");
  assert.equal(replay.publicationId, null);
  assert(attempts.some((result) => result.status === "fulfilled"));
  for (const result of attempts) {
    if (result.status === "fulfilled") assert.deepEqual(result.value, replay);
    else assert.equal(isPrismaSerializationConflict(result.reason), true, String(result.reason));
  }

  const receipts = await db.adminAuditEntry.findMany({
    where: { action: recipeTicketApprovalAction, target: seeded.candidate.id },
  });
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].id, replay.auditId);
  assert.deepEqual(receipts[0].metadata, {
    version: 1,
    intent: proposed.intent,
    changed: false,
    publicationId: null,
  });
  const after = await snapshot();
  assert.deepEqual(
    after,
    baseline.map((value, index) => (index === 4 ? baseline[4] + 1 : value)),
  );
});

test("isolated headliner publication appends without rebilling or queueing provider work", async () => {
  const { edition, source } = await createFixture("headliner-publication");
  await db.festivalEdition.update({ where: { id: edition.id }, data: { status: "CONFIRMED" } });
  const rolledBack = new Error("Discard fixture publication");
  const context = await readRecipeCatalogueContext(db, edition.id);
  const provenanceWhere = { editionId: edition.id };
  const publicationKey = "fixture-reviewed-headliner-publication";
  const queueSizes = (
    tx: Pick<Prisma.TransactionClient, "catalogPlaylistRefresh" | "ingestionNotificationOutbox">,
  ) => Promise.all([tx.catalogPlaylistRefresh.count(), tx.ingestionNotificationOutbox.count()]);
  const queues = await queueSizes(db);
  await assert.rejects(
    db.$transaction(
      async (tx) => {
        const makeArtist = (name: string) =>
          tx.artist.create({
            data: {
              slug: `fixture-headliner-${name}`,
              name,
              identityState: "LINKED",
              genres: [],
              topTracks: [],
              recentSetlists: [],
              freshness: {},
            },
          });
        const [existing, cancelled, regular, added] = await Promise.all(
          ["existing", "cancelled", "regular", "added"].map(makeArtist),
        );
        await tx.lineupEntry.createMany({
          data: [
            { editionId: edition.id, artistId: existing.id, billing: "HEADLINER", position: 2 },
            {
              editionId: edition.id,
              artistId: cancelled.id,
              billing: "HEADLINER",
              position: 5,
              status: "CANCELLED",
            },
            { editionId: edition.id, artistId: regular.id, billing: "LINEUP", position: 10 },
          ],
        });
        const before = await readRecipeCatalogueContext(tx, edition.id);
        const observedAt = "2026-12-01T10:00:00.000Z";
        const request = {
          editionId: edition.id,
          editionYear: edition.year,
          festivalSlug: source.festivalSlug,
          sourceId: publicationKey,
          artistIds: [],
          lineupSource: { url: source.url, observedAt },
          evidence: { fixture: true },
        };
        assert.equal(await publishReviewedHeadlinerAdditions(tx, request), null);
        assert.deepEqual(await readRecipeCatalogueContext(tx, edition.id), before);
        const publication = await publishReviewedHeadlinerAdditions(tx, {
          ...request,
          artistIds: [added.id],
        });
        assert(publication);
        assert.deepEqual(publication.fields, ["headliners"]);
        assert.deepEqual(publication.affectedArtistIds, [added.id]);
        assert.equal(publication.lineupChanged, true);
        assert.equal(publication.playlistRefreshRequested, false);
        const after = await readRecipeCatalogueContext(tx, edition.id);
        assert.deepEqual(
          { ...after, lineup: after.lineup.filter(({ artistId }) => artistId !== added.id) },
          before,
        );
        assert.deepEqual(
          after.lineup.find(({ artistId }) => artistId === added.id),
          {
            artistId: added.id,
            billing: "HEADLINER",
            position: 6,
            status: "ANNOUNCED",
            artist: { name: added.name, aliases: [] },
          },
        );
        const [provenance, ...others] = await tx.editionProvenance.findMany({
          where: provenanceWhere,
        });
        assert.deepEqual(others, []);
        assert.equal(provenance.field, "headliners");
        assert.equal(provenance.url, source.url);
        assert.equal(provenance.checkedAt.toISOString(), observedAt);
        assert.deepEqual(await queueSizes(tx), queues);
        throw rolledBack;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    (error) => error === rolledBack,
  );
  assert.deepEqual(await readRecipeCatalogueContext(db, edition.id), context);
  assert.equal(await db.editionProvenance.count({ where: provenanceWhere }), 0);
  assert.equal(await db.catalogPublication.count({ where: { sourceId: publicationKey } }), 0);
  assert.deepEqual(await queueSizes(db), queues);
});

test("combined reviewed roster additions share one publication and exact notifications", async () => {
  const { edition, source, user, origin } = await createFixture("combined-roster-publication");
  const rollback = new Error("Discard combined roster fixture");
  const key = "fixture-reviewed-combined-roster";
  const festivalId = `${source.festivalSlug}:${edition.year}`;
  await assert.rejects(
    db.$transaction(
      async (tx) => {
        await tx.festivalEdition.update({
          where: { id: edition.id },
          data: { status: "CONFIRMED" },
        });
        const names = [
          "Original Featured",
          "Original Regular",
          "New Featured",
          "Zulu Regular",
          "Alpha Regular",
        ];
        const ids: string[] = [];
        for (const [i, name] of names.entries()) {
          const { id } = await tx.artist.create({
            data: {
              slug: `fixture-combined-roster-${i}`,
              name,
              identityState: "LINKED",
              genres: [],
              topTracks: [],
              recentSetlists: [],
              freshness: {},
            },
          });
          ids.push(id);
        }
        const [oldHeadliner, oldRegular, newHeadliner, regularFirst, regularSecond] = ids;
        await tx.lineupEntry.createMany({
          data: [
            { editionId: edition.id, artistId: oldHeadliner, billing: "HEADLINER", position: 2 },
            {
              editionId: edition.id,
              artistId: oldRegular,
              billing: "LINEUP",
              position: 5,
              status: "CANCELLED",
            },
          ],
        });
        await tx.artistWatch.create({
          data: { userId: user.id, artistId: newHeadliner, channel: "TELEGRAM" },
        });
        const baseline = await readRecipeCatalogueContext(tx, edition.id);
        const headliners = {
          artistIds: [newHeadliner],
          lineupSource: { url: origin + "/featured", observedAt: "2026-12-01T10:00:00.000Z" },
        };
        const lineup = {
          artistIds: [regularFirst, regularSecond],
          lineupSource: { url: origin + "/regular", observedAt: "2026-12-01T10:01:00.000Z" },
        };
        const input = {
          sourceId: key,
          editionId: edition.id,
          festivalSlug: source.festivalSlug,
          editionYear: edition.year,
          headliners,
          lineup,
          evidence: { fixture: true },
        };
        await assert.rejects(
          publishReviewedRosterAdditions(tx, {
            ...input,
            lineup: { ...lineup, artistIds: [newHeadliner] },
          }),
          /distinct artist IDs/,
        );
        assert.deepEqual(await readRecipeCatalogueContext(tx, edition.id), baseline);
        const result = await publishReviewedRosterAdditions(tx, input);
        assert(result);
        assert.deepEqual(result.fields, ["headliners", "lineup"]);
        assert.deepEqual(result.affectedArtistIds, ids.slice(2).sort());
        assert.equal(result.playlistRefreshRequested, false);
        const current = await readRecipeCatalogueContext(tx, edition.id);
        assert.deepEqual(
          current.lineup.filter(({ artistId }) => ids.slice(0, 2).includes(artistId)),
          baseline.lineup,
        );
        for (const [billing, expected] of [
          ["HEADLINER", [[newHeadliner, 3]]],
          [
            "LINEUP",
            [
              [regularFirst, 6],
              [regularSecond, 7],
            ],
          ],
        ] as const) {
          assert.deepEqual(
            current.lineup
              .filter((entry) => entry.billing === billing && ids.slice(2).includes(entry.artistId))
              .map(({ artistId, position }) => [artistId, position]),
            expected,
          );
        }
        const provenance = await tx.editionProvenance.findMany({
          where: { editionId: edition.id },
          orderBy: { field: "asc" },
        });
        assert.deepEqual(
          provenance.map(({ field, url, checkedAt }) => [field, url, checkedAt.toISOString()]),
          [
            ["headliners", headliners.lineupSource.url, headliners.lineupSource.observedAt],
            ["lineup", lineup.lineupSource.url, lineup.lineupSource.observedAt],
          ],
        );
        const events = await tx.notificationEvent.findMany({
          where: { festivalId },
          include: { deliveries: { select: { userId: true, channel: true, status: true } } },
        });
        assert.deepEqual(events.map(({ artistId }) => artistId).sort(), result.affectedArtistIds);
        for (const event of events) {
          assert.equal(event.type, "ARTIST_ADDED");
          assert.deepEqual(event.payload, {
            artistId: event.artistId,
            editionId: edition.id,
            publicationId: result.id,
          });
          assert.deepEqual(
            event.deliveries,
            event.artistId === newHeadliner
              ? [{ userId: user.id, channel: "TELEGRAM", status: "PENDING" }]
              : [],
          );
        }
        throw rollback;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    (error) => error === rollback,
  );
  assert.equal(await db.catalogPublication.count({ where: { sourceId: key } }), 0);
  assert.equal(await db.notificationEvent.count({ where: { festivalId } }), 0);
  assert.equal(await db.editionProvenance.count({ where: { editionId: edition.id } }), 0);
  assert.deepEqual((await readRecipeCatalogueContext(db, edition.id)).lineup, []);
});

test("ticket baselines compare exact claim-time values and bounded field provenance", async () => {
  const { edition, origin } = await createFixture("ticket-context");
  const checkedAt = new Date("2026-01-02T00:00:00.000Z");
  const url = origin + "/passes";
  const data = { editionId: edition.id, url, checkedAt, note: "Synthetic evidence" };
  const existing = await db.editionProvenance.create({ data: { ...data, field: "ticketStatus" } });
  const read = (version: 3 | 4) =>
    db.$transaction((tx) => readRecipeCatalogueContext(tx, edition.id, version), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });

  const previous = await read(3);
  const pinned = await read(4);
  assert(pinned.version === 4);
  assert.equal(pinned.tickets.ticketStatus, "UNKNOWN");
  assert.equal(pinned.tickets.ticketsUrl, null);
  assert.deepEqual(decodeRecipeCatalogueContext(pinned, edition.id), pinned);
  assert.equal(decodeRecipeCatalogueContext(pinned, randomUUID()), null);
  assert.equal(decodeRecipeCatalogueContext({ ...pinned, tickets: {} }, edition.id), null);
  assert.equal(catalogueContextMatches(previous, pinned), false);
  assert.equal(catalogueContextMatches(pinned, previous), false);

  await db.editionProvenance.create({ data: { ...data, field: "lineup" } });
  assert.equal(catalogueContextMatches(await read(4), pinned), true);

  for (const [change, restore] of [
    [{ ticketStatus: "AVAILABLE" }, { ticketStatus: "UNKNOWN" }],
    [{ ticketsUrl: url }, { ticketsUrl: null }],
  ] as const) {
    await db.festivalEdition.update({ where: { id: edition.id }, data: change });
    assert.equal(catalogueContextMatches(await read(4), pinned), false);
    assert.deepEqual(await read(3), previous);
    await db.festivalEdition.update({ where: { id: edition.id }, data: restore });
    assert.equal(catalogueContextMatches(await read(4), pinned), true);
  }

  await db.editionProvenance.update({ where: { id: existing.id }, data: { note: "Revised" } });
  const changed = await read(4);
  assert(changed.version === 4);
  assert.equal(changed.tickets.ticketStatus, pinned.tickets.ticketStatus);
  assert.equal(changed.tickets.ticketsUrl, pinned.tickets.ticketsUrl);
  assert.notEqual(changed.tickets.provenanceSha256, pinned.tickets.provenanceSha256);
  assert.equal(catalogueContextMatches(changed, pinned), false);

  await db.editionProvenance.update({
    where: { id: existing.id },
    data: { note: "a".repeat(262_144) },
  });
  await assert.rejects(read(4), /Ticket provenance exceeds its comparison limits/);
  assert.deepEqual(await read(3), previous);
});

test("revision rollback preserves a committed notification and its original retry lineage", async () => {
  const { origin, festival, edition, source, user, scope, makeBinding, makeRecipe } =
    await createFixture("pending-notification-rollback");
  await db.festivalSource.update({
    where: { id: source.id },
    data: { parserKey: "manual_review" },
  });
  await db.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
  const festivalId = festival.slug + ":" + edition.year;
  await db.notificationPreference.create({
    data: {
      userId: user.id,
      festivalId,
      eventType: "FESTIVAL_DATE_MOVED",
      channel: "EMAIL",
      frequency: "IMMEDIATE",
    },
  });
  const dedupeKey = festivalId + ":previous-publication";
  const occurredAt = new Date();
  // Seed the durable state left by an earlier legacy publication. The due-worker
  // suite separately exercises its production transaction that creates this pair.
  const publication = await db.catalogPublication.create({
    data: {
      source: "INGESTION",
      sourceId: dedupeKey,
      festivalSlug: festival.slug,
      editionYear: edition.year,
      actorLabel: "automatic-ingestion",
      fields: ["startDate"],
      notificationOutbox: {
        create: {
          dedupeKey,
          event: {
            dedupeKey,
            festivalId,
            type: "FESTIVAL_DATE_MOVED",
            title: "Test publication",
            message: "Earlier published date changes",
            occurredAt: occurredAt.toISOString(),
          },
        },
      },
    },
  });
  const getOutbox = () =>
    db.ingestionNotificationOutbox.findUniqueOrThrow({
      where: { publicationId_dedupeKey: { publicationId: publication.id, dedupeKey } },
    });
  const pending = await getOutbox();
  assert.equal(pending.deliveredAt, null);
  const captures = lineupCaptures(origin, source.url);
  const select = (expectedGeneration: number, revision: number) =>
    changeRecipeActivation(db, {
      ...scope,
      expectedGeneration,
      reason: "Rehearse recovery with an already committed event",
      target: { revision, captures },
    });
  await registerRecipeDraft(db, scope, makeBinding(1), makeRecipe(1, ".old"));
  await registerRecipeDraft(db, scope, makeBinding(2), makeRecipe(2, ".new"));
  await select(0, 1);
  await select(1, 2);
  await select(2, 1);
  assert.equal((await pinActiveRecipe(db, source.id))?.recipe.revision, 1);
  assert.deepEqual(await getOutbox(), pending);
  assert.deepEqual(
    await db.catalogPublication.findUniqueOrThrow({ where: { id: publication.id } }),
    publication,
  );

  const event = () => db.notificationEvent.findUnique({ where: { dedupeKey } });
  const deliveries = () =>
    db.notificationDelivery.findMany({ where: { event: { dedupeKey }, userId: user.id } });
  await assert.rejects(
    drainIngestionNotificationOutbox(db, {
      afterRecord: async () => {
        throw new Error("fixture drain lost its commit");
      },
    }),
    /fixture drain lost its commit/,
  );
  assert.equal(await event(), null);
  assert.deepEqual(await deliveries(), []);
  assert.deepEqual(await getOutbox(), pending);

  await drainIngestionNotificationOutbox(db);
  const recorded = await event();
  assert(recorded);
  assert.equal(recorded.dedupeKey, pending.dedupeKey);
  const acknowledged = await getOutbox();
  assert(acknowledged.deliveredAt);
  assert.deepEqual({ ...acknowledged, deliveredAt: null }, pending);
  const [delivery] = await deliveries();
  assert(delivery);
  assert.equal(delivery.status, "PENDING");
  // Existing subsystem receipt: never send to a real email provider in this exercise.
  const sent = await db.notificationDelivery.update({
    where: { id: delivery.id },
    data: { status: "SENT", attempts: 1, sentAt: new Date() },
  });
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 3,
    reason: "Verify delivered receipt survives returning to legacy",
    target: null,
  });
  assert.equal(await pinActiveRecipe(db, source.id), null);
  await drainIngestionNotificationOutbox(db);
  assert.deepEqual(await event(), recorded);
  assert.deepEqual(await deliveries(), [sent]);
  assert.deepEqual(await getOutbox(), acknowledged);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: festival.slug } }), 1);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { festivalSlug: festival.slug } }),
    0,
  );
});

async function earlyOrganizerFixture(key: string, dueInMs = 6 * 86400_000) {
  const { source, edition, scope, user } = await createFixture(key);
  const where = { id: source.id };
  const cadence = 7 * 86400_000;
  const nextRunAt = new Date(Date.now() + dueInMs);
  const lastSuccessAt = new Date(nextRunAt.getTime() - cadence);
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { startDate: new Date("2027-07-01"), endDate: new Date("2027-07-04") },
  });
  await db.festivalSource.update({
    where,
    data: {
      url: organizerTermsUrl,
      parserKey: "manual_review",
      configurationBackfilledAt: new Date(),
      cadenceSeconds: cadence / 1000,
      nextRunAt,
      lastSuccessAt,
      lastAttemptAt: lastSuccessAt,
    },
  });
  await registerRecipeDraft(db, scope, organizerFixtureBinding, organizerFixtureRecipe);
  const target = {
    revision: 1,
    captures: [
      {
        url: organizerTermsUrl,
        observedAt: new Date().toISOString(),
        format: "html" as const,
        body: organizerTermsHtml(),
      },
    ],
  };
  await changeRecipeActivation(db, {
    ...scope,
    expectedGeneration: 0,
    target,
    reason: "Exercise the exact early organizer observation",
  });
  const command = {
    operation: "observeEarly" as const,
    requestId: randomUUID(),
    sourceId: source.id,
    editionId: edition.id,
    revision: 1,
    generation: 1,
    reason: "Rehearse early review delivery",
  };
  const getSource = () => db.festivalSource.findUniqueOrThrow({ where });
  const observe = (
    request = command,
    transport: NonNullable<Parameters<typeof observeRecipeEarly>[3]> = () => async () =>
      assert.fail("This early request must not fetch"),
  ) => observeRecipeEarly(db, request, scope.actorId, transport);
  return { source, scope, user, command, target, getSource, observe, nextRunAt, lastSuccessAt };
}

const earlyTerms = (body = organizerTermsHtml()) =>
  new Response(body, { headers: { "content-type": "text/html" } });

test("early organizer observation replays the exact request and preserves its weekly slot", async () => {
  const { command, nextRunAt, source, scope, user, observe, getSource } =
    await earlyOrganizerFixture("early-organizer-review");
  const counts = () =>
    Promise.all([
      db.catalogPublication.count(),
      db.catalogPlaylistRefresh.count(),
      db.ingestionNotificationOutbox.count(),
    ]);
  const before = await counts();
  await assert.rejects(
    observeRecipeEarly(
      db,
      command,
      user.id,
      () => async () => assert.fail("Untrusted actor fetched"),
    ),
    /administrator/u,
  );
  await assert.rejects(observe({ ...command, generation: 2 }), /exact active organizer/u);
  await assert.rejects(observe({ ...command, editionId: "foreign" }), /exact active organizer/u);
  const where = { id: source.id };
  await db.festivalSource.update({ where, data: { enabled: false } });
  assert.deepEqual(await observe(), { status: "blocked", reason: "sourceNotReady" });
  await db.festivalSource.update({ where, data: { enabled: true } });
  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { recordState: "ARCHIVED" },
  });
  await assert.rejects(observe(), /registered source and edition/u);
  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { recordState: "CURRENT" },
  });

  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let fetches = 0;
  const mockedFetch: NonNullable<Parameters<typeof observeRecipeEarly>[3]> =
    () => async (url, options) => {
      assert.equal(url, organizerTermsUrl);
      assert.equal(options.redirect, "manual");
      fetches++;
      entered.resolve();
      await proceed.promise;
      return earlyTerms();
    };
  const first = observe(command, mockedFetch);
  const duplicate = observe(command, mockedFetch);
  const both = Promise.all([first, duplicate]);
  try {
    await Promise.race([
      entered.promise,
      both.then(() => assert.fail("No source request was made")),
    ]);
    const simultaneous = await Promise.race([first, duplicate]);
    assert.equal(simultaneous.status, "running");
    const already = await observe();
    assert(already.status === "running" && "attemptId" in already);
    assert.deepEqual(simultaneous, already);
    assert.equal((await getSource()).leaseRecipeAttemptId, already.attemptId);
    assert.equal(already.originalNextRunAt, nextRunAt.toISOString());
    await assert.rejects(observe({ ...command, reason: "Different intent" }), /already used/u);
    assert.deepEqual(await observe({ ...command, requestId: randomUUID() }), {
      status: "blocked",
      reason: "sourceNotReady",
    });
  } finally {
    proceed.resolve();
  }
  const result = (await both).find((receipt) => receipt.status === "reviewPending");
  assert(result && "attemptId" in result && result.candidateId);
  assert.equal(fetches, 1);
  assert.deepEqual(await observe(), result);
  const after = await getSource();
  assert.deepEqual(after.nextRunAt, nextRunAt);
  assert.equal(after.reviewPinId, result.attemptId);
  assert.deepEqual(after.updatedAt, after.lastAttemptAt);
  assert.equal(after.leaseOwner, null);
  assert.equal(
    (
      await inspectStagedRecipeReview(db, {
        candidateId: result.candidateId,
        actorId: scope.actorId,
      })
    ).status,
    "pendingMatch",
  );
  assert.deepEqual(await observe({ ...command, requestId: randomUUID() }), {
    status: "blocked",
    reason: "sourceNotReady",
  });

  const queued = await readRecipeImportEvent(db, result.attemptId);
  assert(queued);
  const { event } = await prepareImportEvent(db, queued);
  assert(event?.kind === "recipe" && event.notice === "review");
  assert.equal(event.candidateId, result.candidateId);
  assert.deepEqual(await verifyDispatchEvent(db, event), { ready: true, obsolete: false });
  const outboxKey = "import-event-recipe-" + result.attemptId;
  const outbox = await db.operationalState.findUniqueOrThrow({ where: { key: outboxKey } });
  const readyAt = new Date(0);
  await db.operationalState.update({
    where: { key: outboxKey },
    data: {
      updatedAt: readyAt,
      payload: { ...(outbox.payload as Prisma.JsonObject), notBefore: readyAt.toISOString() },
    },
  });
  const sent: DispatchEvent[] = [];
  assert.deepEqual(
    await drainImportEvents(
      db,
      async (notice) => {
        sent.push(notice);
      },
      1,
    ),
    {
      delivered: 1,
      failed: 0,
    },
  );
  assert.deepEqual(sent, [event]);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: source.id } }), 1);
  assert.equal(
    await db.adminAuditEntry.count({
      where: {
        action: "ingestion.recipe.observe-early",
        actorId: scope.actorId,
        target: source.id,
      },
    }),
    1,
  );
  assert.deepEqual(await counts(), before);
});

test("early organizer denial respects the shared origin and receipt retry window", async () => {
  const { command, observe, nextRunAt, lastSuccessAt, getSource } = await earlyOrganizerFixture(
    "early-organizer-deferred",
    3 * 60_000,
  );
  const origin = organizerFixtureBinding.origin;
  const budget = createPostgresRecipeOriginBudget(db);
  const hold = await budget(origin);
  assert(!("reason" in hold));
  try {
    const deferred = await observe();
    assert(deferred.status === "deferred" && "retryAt" in deferred && deferred.retryAt);
    assert.equal(deferred.reason, "originBusy");
    assert.deepEqual(await observe(), deferred);
    const source = await getSource();
    assert.equal(source.nextRunAt?.toISOString(), deferred.retryAt);
    assert(source.nextRunAt && source.nextRunAt < nextRunAt);
    assert.deepEqual(await observe({ ...command, requestId: randomUUID() }), {
      status: "blocked",
      reason: "deferred",
      retryAt: deferred.retryAt,
    });
    assert.equal(await readRecipeImportEvent(db, deferred.attemptId), null);
  } finally {
    await hold.finish(undefined);
  }

  await db.operationalState.update({
    where: { key: earlyObservationPauseKey(command.sourceId) },
    data: { payload: { retryAt: new Date(0).toISOString() } },
  });
  const pause = await budget(origin);
  assert(!("reason" in pause));
  try {
    assert(await pause.finish("300"));
    const longer = await observe({ ...command, requestId: randomUUID() });
    assert(longer.status === "deferred" && "retryAt" in longer && longer.retryAt);
    assert.equal(longer.reason, "originPaused");
    const row = await getSource();
    assert.equal(row.nextRunAt?.toISOString(), longer.retryAt);
    assert(row.nextRunAt && row.nextRunAt > nextRunAt);
    assert.deepEqual(row.lastSuccessAt, lastSuccessAt);
    assert.equal(row.consecutiveFailures, 0);
  } finally {
    await db.importerRecipeOriginBudget.update({
      where: { origin },
      data: { retryAtMs: BigInt(0) },
    });
  }
});

test("early organizer failures enter native backoff and rollback interrupts a running attempt", async () => {
  const failed = await earlyOrganizerFixture("early-organizer-failure");
  const failure = await failed.observe(
    failed.command,
    () => async () => earlyTerms(organizerTermsHtml("2-3-4-5 July 2027")),
  );
  assert(failure.status === "failed" && "attemptId" in failure);
  assert.equal(failure.reason, "recipeEditionDatesMismatch");
  const health = await failed.getSource();
  assert.deepEqual(health.lastSuccessAt, failed.lastSuccessAt);
  assert.equal(health.consecutiveFailures, 1);
  assert.equal(health.lastError, "parser_error");
  assert.equal(health.nextRunAt!.getTime() - health.lastAttemptAt!.getTime(), 3600_000);
  assert.equal(failure.retryAt, health.nextRunAt?.toISOString());
  assert.deepEqual(await failed.observe(), failure);
  assert.deepEqual(await failed.observe({ ...failed.command, requestId: randomUUID() }), {
    status: "blocked",
    reason: "sourceNotReady",
  });
  const queued = await readRecipeImportEvent(db, failure.attemptId);
  assert(queued?.notice === "recipeEditionDatesMismatch");
  assert.equal(health.reviewPinId, null);

  const stale = await earlyOrganizerFixture("early-organizer-rollback");
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const run = stale.observe(stale.command, () => async () => {
    entered.resolve();
    await proceed.promise;
    return earlyTerms();
  });
  const interrupted = assert.rejects(run, /recipe|capture|lease/u);
  try {
    await Promise.race([entered.promise, run.then(() => assert.fail("Expected a live attempt"))]);
    const active = await stale.observe();
    assert(active.status === "running" && "claimedAt" in active);
    await db.festivalSource.update({
      where: { id: stale.source.id },
      data: { updatedAt: new Date(Date.parse(active.claimedAt) + 1) },
    });
    assert.equal((await stale.observe()).status, "interrupted");
    await changeRecipeActivation(db, {
      ...stale.scope,
      expectedGeneration: 1,
      target: null,
      reason: "Rehearse rollback during acquisition",
    });
  } finally {
    proceed.resolve();
  }
  await interrupted;
  const original = await stale.observe();
  assert(original.status === "interrupted" && "attemptId" in original);
  assert.equal(await readRecipeImportEvent(db, original.attemptId), null);
  assert.deepEqual((await stale.getSource()).nextRunAt, stale.nextRunAt);
  await changeRecipeActivation(db, {
    ...stale.scope,
    expectedGeneration: 2,
    target: stale.target,
    reason: "Reselect same immutable draft",
  });
  assert.deepEqual(await stale.observe(), original);
  await assert.rejects(
    stale.observe({ ...stale.command, requestId: randomUUID() }),
    /exact active organizer/u,
  );
});

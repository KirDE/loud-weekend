import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Prisma } from "@prisma/client";
import { publishReviewedRosterAdditions } from "../lib/catalog/publication.ts";
import { OPERATOR_EMAIL, OPERATOR_ID } from "../lib/admin-operator-identity.ts";
import {
  claimNextDueSource,
  claimRecipeSourceLease,
  completeRecipeSourceLease,
  releaseOwnedSourceLease,
  renewSourceLease,
} from "../lib/ingestion/lease.ts";
import { drainIngestionNotificationOutbox } from "../lib/ingestion/notification-outbox.ts";
import { CAPTURE_QUOTA_BYTES } from "../lib/ingestion/program-budgets.ts";
import {
  changeRecipeActivation,
  findRecipeActivationReceipt,
} from "../lib/ingestion/recipes/activation.ts";
import { readActiveStoredRecipe } from "../lib/ingestion/recipes/active-recipe.ts";
import {
  readWorkerProgramCaptures,
  storeWorkerRecipeCaptures,
} from "../lib/ingestion/recipes/capture-store.ts";
import {
  catalogueContextMatches,
  decodeRecipeCatalogueContext,
  readRecipeCatalogueContext,
} from "../lib/ingestion/recipes/catalogue-context.ts";
import {
  previewRecipeDraft,
  registerRecipeDraft,
  validateStoredRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { observeRecipeEarly } from "../lib/ingestion/recipes/early-observation.ts";
import { listPendingRecipeCandidates } from "../lib/ingestion/recipes/pending-candidates.ts";
import { createPostgresRecipeOriginBudget } from "../lib/ingestion/recipes/postgres-origin-budget.ts";
import { compareRecipeDrafts } from "../lib/ingestion/recipes/program-comparison.ts";
import {
  approveRecipeLineup,
  inspectRecipeLineupIdentities,
} from "../lib/ingestion/recipes/review-lineup.ts";
import {
  inspectStagedRecipeReview,
  lockCompletedRecipeCandidate,
  lockRecipeReviewInput,
} from "../lib/ingestion/recipes/review-preflight.ts";
import { rejectRecipeReview } from "../lib/ingestion/recipes/review-rejection.ts";
import { stageWorkerRecipeReview } from "../lib/ingestion/recipes/review-staging.ts";
import { supersedeRecipeReview } from "../lib/ingestion/recipes/review-supersession.ts";
import { runClaimedRecipe } from "../lib/ingestion/recipes/run-claimed-recipe.ts";
import { withRefusedInserts } from "./support/refused-inserts.ts";
import { inspectProgramShadow } from "../lib/ingestion/recipes/shadow.ts";
import { recipeSourceAuthorityKey } from "../lib/ingestion/recipes/source-authority.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import { isPrismaSerializationConflict } from "../lib/prisma-errors.ts";
import { selectArchiveProgram } from "./support/archive-program.ts";
import { dropCaptureBodies } from "./support/capture-bodies.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { programTarget, selectProgram } from "./support/program-selection.ts";
import { datedLineupFixtureRecipe } from "./support/recipe-lineup-cards.ts";
import { databaseOf, type Database } from "../lib/database.ts";
import { within } from "../lib/transaction-bridge.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
// The immutable fixture is the last suite before CI discards its disposable database.
const db = createPrismaClient();
test.after(() => db.$disconnect());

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

type Draft = Parameters<typeof selectProgram>[2];

const authority = { artistPathPrefix: "/acts/", continuationText: "More to come." };
const run = { trigger: "MANUAL" as const, sourceCommit: "a".repeat(40) };
const inRepeatableRead = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };
const inSerializable = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };

/** A source of a dated edition with one announced act, and a program that reads its line-up links. */
async function createFixture(name: string) {
  const key = `${name}-${randomUUID().replaceAll("-", "")}`;
  const slug = `recipe-draft-${key}`;
  const origin = `https://${slug}.example.test`;
  const url = origin + "/edition";
  const festival = await db.festival.create({
    data: {
      slug,
      name: "Synthetic Recipe Draft",
      officialUrl: origin,
      country: "Testland",
      countryCode: "DE",
      genres: [],
      editions: {
        create: {
          year: 2027,
          startDate: new Date("2027-07-07"),
          endDate: new Date("2027-07-10"),
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          recordState: "CURRENT",
          completeness: "PARTIAL",
          sourceUpdatedAt: new Date("2026-01-01"),
        },
      },
    },
    include: { editions: true },
  });
  const [edition] = festival.editions;
  const createArtist = (name: string, linked = false) =>
    db.artist.create({
      data: {
        slug: `${slug}-${name.toLowerCase().replaceAll(" ", "-")}`,
        name: `${name} ${key}`,
        identityState: linked ? "LINKED" : "UNRESOLVED",
        genres: [],
        aliases: [],
        topTracks: [],
        recentSetlists: [],
        freshness: {},
        ...(linked && {
          identities: { create: { provider: "spotify", externalId: `${key}-${name}` } },
        }),
      },
    });
  const first = await createArtist("First Act");
  await db.lineupEntry.create({
    data: { editionId: edition.id, artistId: first.id, billing: "LINEUP", position: 0 },
  });
  const source = await db.festivalSource.create({
    data: {
      festivalId: festival.id,
      festivalSlug: slug,
      url,
      editionId: edition.id,
      editionYear: edition.year,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      configurationBackfilledAt: new Date(),
      enabled: true,
    },
  });
  const admin = await db.user.create({
    data: { email: `recipe-admin-${key}@example.test`, role: "ADMIN" },
  });
  const user = await db.user.create({ data: { email: `recipe-viewer-${key}@example.test` } });
  const scope = { sourceId: source.id, editionId: edition.id, actorId: admin.id };
  const makeBinding = (revision = 1, path = "/edition") => ({
    version: 1,
    bindingId: "fixture",
    revision,
    editionYear: 2027,
    origin,
    entryPath: path,
    documentPaths: [path],
  });
  const locators = { scope: "main", heading: "h1", date: ".dates", continuation: ".more" };
  const makeProgram = (revision = 1) => linkedLineupProgram(slug, locators, revision);
  const makePage = (...artists: { name: string }[]) =>
    `<html><head><link rel="canonical" href="${url}"></head><body>` +
    '<p class="dates">7 - 10 July 2027</p><main><h1>Line-up 2027</h1>' +
    artists.map(({ name }, index) => `<a href="/acts/${index}">${name}</a>`).join("") +
    '<p class="more">More to come.</p></main></body></html>';
  const page = makePage(first);
  const pair = (revision: number) => ({ binding: makeBinding(), recipe: makeProgram(revision) });
  const target = (revision: number) => programTarget(db, scope, pair(revision), page, authority);
  const select = (revision = 1, draft: Draft = pair(revision)) =>
    selectProgram(db, scope, draft, page, authority);
  const deselect = (expectedGeneration: number) =>
    changeRecipeActivation(databaseOf(db), {
      ...scope,
      expectedGeneration,
      reason: "Deselect the fixture program",
      target: null,
    });
  const active = () =>
    databaseOf(db).transaction((tx) => readActiveStoredRecipe(tx, source.id, "preview"), {
      isolationLevel: "RepeatableRead",
    });
  const claim = async (owner = randomUUID()) => {
    await db.festivalSource.update({ where: { id: source.id }, data: { nextRunAt: null } });
    return claimRecipeSourceLease(databaseOf(db), { ...scope, owner, ttlMs: 120_000 });
  };
  return {
    origin,
    url,
    festival,
    edition,
    first,
    source,
    admin,
    user,
    scope,
    makeBinding,
    makeProgram,
    makePage,
    page,
    createArtist,
    target,
    select,
    deselect,
    active,
    claim,
  };
}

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

const sealedDocument = ({
  url,
  observedAt,
  body,
}: {
  url: string;
  observedAt: string;
  body: string;
}) => ({
  url,
  observedAt,
  sha256: createHash("sha256").update(body).digest("hex"),
});
const documentsOf = (receipt: unknown) =>
  (receipt as { documents: ReturnType<typeof sealedDocument>[] }).documents.map(
    ({ url, observedAt, sha256 }) => ({ url, observedAt, sha256 }),
  );

const htmlResponse = (body: string | null, status = 200) =>
  new Response(body, { status, headers: { "content-type": "text/html" } });

test("a retired declarative draft stays readable as history and no operation runs it", async () => {
  const { source, scope, user, makeBinding, makeProgram, page, url, select, deselect, active } =
    await createFixture("retired-declarative");
  const retired = /Declarative recipes are retired: they stay readable as history/;
  const { sourceId, editionId, actorId } = scope;
  const binding = makeBinding();
  const recipe = {
    ...datedLineupFixtureRecipe,
    recipeId: "retired",
    steps: datedLineupFixtureRecipe.steps,
  };
  assert.throws(() => validateStoredRecipeDraft(binding, recipe), retired);
  assert.throws(() => validateStoredRecipeDraft(binding, { version: 1 }), retired);
  await assert.rejects(registerRecipeDraft(databaseOf(db), scope, binding, recipe), retired);
  assert.equal(await db.importerRecipeDraft.count({ where: { sourceId } }), 0);

  // The row that an earlier release registered.
  const data = { sourceId, editionId, revision: 1, binding, recipe };
  await db.importerRecipeDraft.create({ data });
  await registerRecipeDraft(
    databaseOf(db),
    { ...scope, draftRevision: 2 },
    binding,
    makeProgram(2),
  );
  const captures = [
    { url, format: "html" as const, observedAt: "2026-12-01T10:00:00.000Z", body: page },
  ];
  await assert.rejects(
    previewRecipeDraft(databaseOf(db), { sourceId, revision: 1 }, captures),
    retired,
  );
  for (const revisions of [
    { before: 1, after: 2 },
    { before: 2, after: 1 },
  ])
    await assert.rejects(
      compareRecipeDrafts(databaseOf(db), {
        sourceId,
        actorId,
        revisions,
        input: { mode: "shared", captures },
      }),
      retired,
    );
  const selected = await select(2);
  const { programEvidence } = await programTarget(
    db,
    scope,
    { binding, recipe: makeProgram(2) },
    page,
    authority,
  );
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), {
      ...scope,
      expectedGeneration: selected.generation,
      reason: "Return to the retired draft",
      target: { revision: 1, captures, programEvidence },
    }),
    retired,
  );
  assert.equal((await active())?.revision, 2);

  // A selection that history left on such a draft is refused as well, until an operator removes it.
  await db.importerRecipeActivation.update({ where: { sourceId }, data: { revision: 1 } });
  await assert.rejects(active(), retired);
  await assert.rejects(
    observeRecipeEarly(
      databaseOf(db),
      {
        operation: "observeEarly",
        requestId: randomUUID(),
        sourceId,
        editionId,
        revision: 1,
        generation: selected.generation,
        reason: "Observe the retired draft",
      },
      actorId,
      () => () => assert.fail("A retired draft must not fetch"),
    ),
    retired,
  );
  await deselect(selected.generation);
  assert.equal(await active(), null);
  assert.deepEqual(
    await db.importerRecipeDraft.findUniqueOrThrow({
      where: { sourceId_revision: { sourceId, revision: 1 } },
      select: { recipe: true, editionId: true },
    }),
    { recipe, editionId },
  );
  assert.equal(await db.ingestionAttempt.count({ where: { requestedUrl: source.url } }), 0);
  assert.equal(user.role, "USER");
});

test("programs keep their exact code in immutable database revisions", async () => {
  const { source, url, scope, user, makeBinding } = await createFixture("parser-program");
  const binding = makeBinding();
  const first = {
    version: 2,
    recipeId: "existing-parser",
    revision: 1,
    engine: "quickjs-wasm-v1",
    source: 'function parse(input) { return { lineup: ["First"] }; } /* \\u0000 */\n',
  };
  const second = { ...first, revision: 2, source: first.source.replace("First", "Second") };
  const validated = validateStoredRecipeDraft(binding, first);
  const withNul = { ...first, source: first.source + "\u0000" };
  assert.throws(() => validateStoredRecipeDraft(binding, withNul), /without NUL/);
  await assert.rejects(registerRecipeDraft(databaseOf(db), scope, binding, withNul), /without NUL/);
  const original = await db.festivalSource.findUniqueOrThrow({ where: { id: source.id } });

  await assert.rejects(
    registerRecipeDraft(databaseOf(db), { ...scope, actorId: user.id }, binding, first),
    /requires an administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(
      databaseOf(db),
      scope,
      { ...binding, documentPaths: ["/wrong"], entryPath: "/wrong" },
      first,
    ),
    /registered source and edition/,
  );
  assert.equal((await registerRecipeDraft(databaseOf(db), scope, binding, first)).revision, 1);
  assert.equal(
    (await registerRecipeDraft(databaseOf(db), { ...scope, draftRevision: 2 }, binding, second))
      .revision,
    2,
  );
  await assert.rejects(
    registerRecipeDraft(databaseOf(db), { ...scope, draftRevision: 3 }, binding, {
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
  const captures = [
    {
      url,
      format: "html" as const,
      observedAt: "2026-12-01T10:00:00.000Z",
      body: "<h1>2027</h1>",
    },
  ];
  const before = await previewRecipeDraft(databaseOf(db), { ...where, revision: 1 }, captures);
  const after = await previewRecipeDraft(databaseOf(db), { ...where, revision: 2 }, captures);
  assert("value" in before && "value" in after);
  assert.deepEqual(before.value, { lineup: ["First"] });
  assert.deepEqual(after.value, { lineup: ["Second"] });
  assert.notEqual(before.programSha256, after.programSha256);
  const foreign = { ...captures[0], url: "https://foreign.example.test/edition" };
  await assert.rejects(
    previewRecipeDraft(databaseOf(db), { ...where, revision: 1 }, [captures[0], foreign]),
    /unauthorized or duplicate capture/,
  );
  await assert.rejects(
    previewRecipeDraft(databaseOf(db), { ...where, revision: 1 }, []),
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

test("drafts pin independent immutable component revisions through a rollback", async () => {
  const { source, scope, makeBinding, makeProgram, select, active } =
    await createFixture("component-revisions");
  const binding = makeBinding();
  const second = makeProgram(2);
  const other = (revision: number) => {
    const program = makeProgram(revision);
    return { ...program, source: program.source + "// Another parser" };
  };
  const register = (draftRevision: number, b = binding, r = second) =>
    registerRecipeDraft(databaseOf(db), { ...scope, draftRevision }, b, r);
  await registerRecipeDraft(databaseOf(db), scope, binding, makeProgram(1));
  await assert.rejects(
    registerRecipeDraft(databaseOf(db), scope, binding, second),
    /draft revision/i,
  );
  assert.equal((await register(10)).revision, 10);
  assert.equal((await register(11, makeBinding(3))).revision, 11);
  await assert.rejects(
    register(12, { ...binding, documentPaths: [...binding.documentPaths, "/archive"] }),
    /already identifies different/i,
  );
  await assert.rejects(register(13, binding, other(2)), /already identifies different/i);
  const raced = await Promise.allSettled([
    register(14, binding, makeProgram(3)),
    register(15, binding, other(3)),
  ]);
  assert.equal(raced.filter(({ status }) => status === "fulfilled").length, 1);
  const loser = raced.find((result) => result.status === "rejected");
  assert.ok(loser?.status === "rejected");
  assert.ok(
    isPrismaSerializationConflict(loser.reason) ||
      /already identifies different/i.test(loser.reason.message),
    String(loser.reason),
  );

  await select(1);
  await select(10, { binding, recipe: second, draftRevision: 10 });
  const pinned = await active();
  assert.equal(pinned?.revision, 10);
  assert.equal(pinned?.binding.revision, 1);
  assert.equal(pinned?.recipe.revision, 2);
  await select(1);
  assert.equal((await active())?.revision, 1);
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
  const registered = await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
  const body = "<p>Official entry 2027</p>";
  const draft = validateStoredRecipeDraft(binding, recipe);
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
  const inspect = (input: unknown = pins) =>
    inspectProgramShadow(databaseOf(db), scope.actorId, input, mock);
  await assert.rejects(inspectProgramShadow(databaseOf(db), user.id, pins, mock), /administrator/);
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
  const other = await registerRecipeDraft(databaseOf(db), scope, linked, {
    ...recipe,
    revision: 2,
  });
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
      databaseOf(db),
      scope.actorId,
      pins,
      () => async () => new Response(data, { headers: { "content-type": "text/html" } }),
    );
    assert.deepEqual(invalid, { status: "unavailable", failures: [{ stepId: "entry", reason }] });
  }
  await assert.rejects(
    inspectProgramShadow(
      databaseOf(db),
      scope.actorId,
      pins,
      () => async () => new Response("{}", { headers: { "content-type": "application/json" } }),
    ),
    /direct HTML/,
  );
  await assert.rejects(
    inspectProgramShadow(databaseOf(db), scope.actorId, pins, () => async () => {
      await db.festivalSource.update({
        where,
        data: { nextRunAt: new Date(Date.now() + 3600000) },
      });
      return new Response(body, { headers: { "content-type": "text/html" } });
    }),
    /changed during shadow/,
  );
  const taken = await createPostgresRecipeOriginBudget(databaseOf(db))(origin);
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
      databaseOf(db),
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
    await Promise.all([
      assert.rejects(invoke({ ...pins, release: "0".repeat(40) }), { code: 1, stdout: "" }),
      assert.rejects(invoke({ ...pins, release, url: "https://other.example.test/" }), {
        code: 1,
        stdout: "",
      }),
      assert.rejects(invoke({ ...pins, release }), {
        code: 3,
        stdout: JSON.stringify({ deployment: release, ...paused }) + "\n",
        stderr: "",
      }),
    ]);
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

test("native due selection fences a live lease across activation and rollback", async (t) => {
  await isolateDueSources(t);
  const { source, scope, deselect, active } = await createFixture("native-selection");
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  const options = () => ({ owner: randomUUID(), now: new Date(), ttlMs: 120_000 });
  assert.equal(
    await claimNextDueSource(databaseOf(db), options()),
    null,
    "nothing is selected yet",
  );
  // A worker of the previous release may still hold a lease without a recipe pin.
  const previous = { id: source.id, owner: randomUUID() };
  await db.festivalSource.update({
    where,
    data: { leaseOwner: previous.owner, leaseExpiresAt: new Date(Date.now() + 120_000) },
  });
  await assert.rejects(selectArchiveProgram(db, scope), /live legacy lease/);
  assert.equal(await active(), null);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), previous), true);

  const first = await selectArchiveProgram(db, scope);
  const selected = await claimNextDueSource(databaseOf(db), options());
  assert(selected?.kind === "recipe");
  assert.equal(selected.lease.id, source.id);
  assert.equal(selected.pin.revision, 1);
  assert.equal(selected.pin.generation, first.generation);
  assert.equal(
    (await db.festivalSource.findUniqueOrThrow({ where })).leaseRecipeAttemptId,
    selected.pin.attemptId,
  );
  assert.equal(await claimNextDueSource(databaseOf(db), options()), null);
  await deselect(first.generation);
  assert.equal(
    await claimNextDueSource(databaseOf(db), options()),
    null,
    "rollback does not steal a live recipe lease",
  );
  const finish = { ...selected.lease, now: new Date(), outcome: "success" as const };
  assert.equal(await completeRecipeSourceLease(databaseOf(db), finish, selected.pin), false);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), selected.lease), true);
  assert.equal(
    await claimNextDueSource(databaseOf(db), options()),
    null,
    "a deselected source is not claimed",
  );
});

test("selection and rollback are audited without catalogue writes", async () => {
  const {
    festival,
    edition,
    source,
    admin,
    user,
    scope,
    makeBinding,
    makeProgram,
    page,
    target,
    select,
    deselect,
    active,
  } = await createFixture("audit");
  const where = { id: source.id };
  await assert.rejects(
    registerRecipeDraft(
      databaseOf(db),
      { ...scope, actorId: user.id },
      makeBinding(),
      makeProgram(),
    ),
    /requires an administrator/,
  );
  await assert.rejects(
    registerRecipeDraft(
      databaseOf(db),
      scope,
      { ...makeBinding(), editionYear: 2028 },
      makeProgram(),
    ),
    /registered source and edition/,
  );
  const schedule = {
    cadenceSeconds: 86400,
    nextRunAt: new Date("2027-01-03T00:00:00.000Z"),
    lastSuccessAt: new Date("2026-12-01T10:00:00.000Z"),
    consecutiveFailures: 3,
    lastError: "fetch_error",
    failureStartedAt: new Date("2026-12-02T10:00:00.000Z"),
  };
  await db.festivalSource.update({ where, data: schedule });
  const targets = [await target(1), await target(2)];
  await assert.rejects(
    db.importerRecipeDraft.updateMany({
      where: { sourceId: source.id },
      data: { editionId: "foreign" },
    }),
    /immutable/,
  );
  const readState = async () => ({
    source: await db.festivalSource.findUnique({ where }),
    audit: await db.adminAuditEntry.findMany({
      where: { resourceKey: source.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    attempts: await db.ingestionAttempt.count({ where: { festivalSlug: festival.slug } }),
    candidates: await db.ingestionCandidate.count({ where: { festivalSlug: festival.slug } }),
    lineup: await db.lineupEntry.count({ where: { editionId: edition.id } }),
  });
  assert.equal(await active(), null);
  await select(1);
  const before = await readState();
  assert.equal(before.audit.length, 3);
  assert(before.audit.every((event) => event.actorId === admin.id));

  const change = (expectedGeneration: number, revision: 1 | 2) => ({
    ...scope,
    expectedGeneration,
    reason: "Validate immutable recipe fixture",
    target: targets[revision - 1],
  });
  const original = change(1, 2);
  const [capture] = original.target.captures;
  assert.equal(await findRecipeActivationReceipt(databaseOf(db), original), null);
  for (const [changed, message] of [
    [{ reason: " " }, /audit reason/],
    [{ actorId: user.id }, /administrator/],
    [{ target: { ...original.target, revision: 4 } }, /./],
    [{ target: { ...original.target, captures: [] } }, /./],
    [{ target: { ...original.target, captures: [{ ...capture, body: page + " " }] } }, /./],
    [
      {
        target: {
          ...original.target,
          captures: [{ ...capture, observedAt: new Date(Date.now() + 86_400_000).toISOString() }],
        },
      },
      /./,
    ],
  ] as const)
    await assert.rejects(
      changeRecipeActivation(databaseOf(db), { ...original, ...changed }),
      message,
    );
  assert.equal((await active())?.revision, 1);
  assert.deepEqual(await readState(), before);

  const updates = await Promise.allSettled([
    changeRecipeActivation(databaseOf(db), original),
    changeRecipeActivation(databaseOf(db), original),
  ]);
  assert.equal(updates.filter((result) => result.status === "fulfilled").length, 1);
  const receipt = await findRecipeActivationReceipt(databaseOf(db), original);
  assert.equal(receipt?.generation, 2);
  assert.equal(receipt?.revision, 2);
  assert.equal(receipt?.sourceId, source.id);
  assert.equal((await active())?.recipe.revision, 2);

  await changeRecipeActivation(databaseOf(db), change(2, 1));
  assert.equal((await active())?.recipe.revision, 1);
  await assert.rejects(changeRecipeActivation(databaseOf(db), original), /activation has changed/);
  await deselect(3);
  assert.equal(await active(), null);

  const beforeLookup = await readState();
  assert.deepEqual(await findRecipeActivationReceipt(databaseOf(db), original), receipt);
  for (const changed of [
    { reason: "Different intent" },
    { expectedGeneration: 2 },
    { sourceId: "other-source" },
    { target: { ...original.target, captures: [{ ...capture, body: page + " " }] } },
  ])
    assert.equal(
      await findRecipeActivationReceipt(databaseOf(db), { ...original, ...changed }),
      null,
    );
  const otherAdmin = await db.user.create({
    data: { email: `recipe-other-admin-${randomUUID()}@example.test`, role: "ADMIN" },
  });
  assert.equal(
    await findRecipeActivationReceipt(databaseOf(db), { ...original, actorId: otherAdmin.id }),
    null,
  );
  await assert.rejects(
    findRecipeActivationReceipt(databaseOf(db), { ...original, actorId: user.id }),
    /requires an administrator/,
  );
  const rollback = {
    ...scope,
    expectedGeneration: 3,
    reason: "Deselect the fixture program",
    target: null,
  };
  const inactive = await findRecipeActivationReceipt(databaseOf(db), rollback);
  assert.equal(inactive?.generation, 4);
  assert.equal(inactive?.revision, null);

  const after = await readState();
  assert.deepEqual(after, beforeLookup);
  const events = after.audit.slice(before.audit.length);
  assert.equal(events[0].id, receipt?.id);
  assert.deepEqual(
    events.map(({ beforeValue }) => (beforeValue as { generation: number }).generation),
    [1, 2, 3],
  );
  assert.deepEqual(
    events.map(({ afterValue }) => (afterValue as { revision: number | null }).revision),
    [2, 1, null],
  );
  assert.deepEqual(
    events.map(({ afterValue }) => documentsOf(afterValue)),
    [targets[1].captures.map(sealedDocument), targets[0].captures.map(sealedDocument), []],
  );
  assert(after.source?.legacyReviewAfter);
  // No selection and no rollback may reset the schedule or the failure history.
  assert.deepEqual(
    { ...after, audit: before.audit, source: { ...after.source, legacyReviewAfter: null } },
    { ...before, source: { ...before.source, legacyReviewAfter: null } },
  );

  // Reconcile a lost rollback response after a newer operator selection.
  await select(2);
  const later = await readState();
  assert.deepEqual(await findRecipeActivationReceipt(databaseOf(db), rollback), inactive);
  await assert.rejects(changeRecipeActivation(databaseOf(db), rollback), /activation has changed/);
  const current = await active();
  assert.equal(current?.generation, 5);
  assert.equal(current?.recipe.revision, 2);
  assert.deepEqual(await readState(), later);
  assert.deepEqual(later.source?.nextRunAt, schedule.nextRunAt);
  assert.equal(later.source?.consecutiveFailures, schedule.consecutiveFailures);
});

test("draft registration keeps one submitted source, edition and administrator", async () => {
  const { scope, makeBinding, makeProgram } = await createFixture("draft-snapshot");
  const other = await createFixture("draft-snapshot-other");
  const input = { ...scope };
  const registered = registerRecipeDraft(databaseOf(db), input, makeBinding(), makeProgram());
  Object.assign(input, { ...other.scope, actorId: other.user.id });
  const { auditId, ...result } = await registered;
  assert.deepEqual(result, { sourceId: scope.sourceId, revision: 1 });
  const saved = await db.importerRecipeDraft.findUniqueOrThrow({
    where: { sourceId_revision: result },
  });
  assert.equal(saved.editionId, scope.editionId);
  assert.equal(await db.importerRecipeDraft.count({ where: { sourceId: other.source.id } }), 0);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: auditId } });
  assert.equal(audit.actorId, scope.actorId);
  assert.equal((audit.afterValue as { editionId: string }).editionId, scope.editionId);
});

test("route revisions stay stored but only the currently registered route may be selected", async () => {
  const { origin, url, source, scope, makeBinding, makeProgram, select, deselect, active, page } =
    await createFixture("route");
  await select(1);
  const where = { id: source.id };
  const nextUrl = origin + "/replacement";
  await db.festivalSource.update({ where, data: { url: nextUrl } });
  await assert.rejects(active(), /registered source and edition/);
  const moved = { binding: makeBinding(2, "/replacement"), recipe: makeProgram(2) };
  await deselect(1);
  const change = {
    ...scope,
    expectedGeneration: 2,
    reason: "Select the replacement route",
    target: await programTarget(db, scope, moved, page.replace(url, nextUrl), authority),
  };
  await selectProgram(db, scope, moved, page.replace(url, nextUrl), authority);
  assert.equal((await active())?.binding.entryPath, "/replacement");

  await db.festivalSource.update({ where, data: { url } });
  await assert.rejects(active(), /registered source and edition/);
  await deselect(3);
  await assert.rejects(
    changeRecipeActivation(databaseOf(db), { ...change, expectedGeneration: 4 }),
    /registered source and edition/,
  );
  await select(1);
  assert.equal((await active())?.binding.entryPath, "/edition");

  await db.festivalEdition.update({
    where: { id: scope.editionId },
    data: { recordState: "ARCHIVED" },
  });
  await assert.rejects(
    registerRecipeDraft(databaseOf(db), scope, makeBinding(3), makeProgram(3)),
    /registered source and edition/,
  );
  await assert.rejects(active(), /registered source and edition/);
  await deselect(5);
  const stored = { sourceId: source.id, revision: 1 };
  const observedAt = "2026-12-01T10:00:00.000Z";
  const history = await previewRecipeDraft(databaseOf(db), stored, [
    { url, format: "html", observedAt, body: page },
  ]);
  assert.equal(history.status, "parsed");
  assert.equal(await active(), null);
});

test("keeps the submitted selection intent stable through asynchronous authorization", async () => {
  const { scope, user, select, target } = await createFixture("stable-intent");
  await select(1);
  const original = {
    ...scope,
    expectedGeneration: 1,
    reason: "Approve the second revision",
    target: await target(2),
  };
  const change = structuredClone(original);
  const pending = changeRecipeActivation(databaseOf(db), change);
  change.actorId = user.id;
  change.reason = "Substituted reason";
  change.target.revision = 1;
  change.target.captures[0].body += "<!-- substituted evidence -->";
  assert.equal((await pending).revision, 2);
  const lookup = structuredClone(original);
  const receiptPromise = findRecipeActivationReceipt(databaseOf(db), lookup);
  lookup.target.revision = 1;
  lookup.expectedGeneration = 2;
  const receipt = await receiptPromise;
  assert.equal(receipt?.revision, 2);
  assert.equal(receipt?.generation, 2);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: receipt.id } });
  assert.equal(audit.actorId, scope.actorId);
  assert.equal((audit.metadata as { reason: string }).reason, original.reason);
  assert.deepEqual(documentsOf(audit.afterValue), original.target.captures.map(sealedDocument));
  assert.equal(
    await findRecipeActivationReceipt(databaseOf(db), { ...change, actorId: scope.actorId }),
    null,
  );
});

test("recipe completion fences stale generations and replacement leases after rollback", async () => {
  const { origin, source, scope, first, makeBinding, createArtist, select, active } =
    await createFixture("lease-fence");
  const now = new Date();
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: {
      consecutiveFailures: 1,
      lastError: "fetch_error",
      failureStartedAt: now,
    },
  });
  const owner = randomUUID();
  const claim = (owner: string, editionId = scope.editionId) =>
    claimRecipeSourceLease(databaseOf(db), {
      owner,
      ttlMs: 60_000,
      editionId,
      sourceId: source.id,
    });
  assert.equal(await claim(owner), null, "an inactive recipe does not claim a source");
  await select(1);
  assert.equal(await claim(owner, "another-edition"), null);
  const beforeClaim = await db.festivalSource.findUniqueOrThrow({ where });
  await withRefusedInserts(db, "RecipeAttemptPin", () =>
    assert.rejects(claim(owner), /injected insert failure/),
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), beforeClaim);
  assert.equal(await db.recipeAttemptPin.count({ where: { sourceId: source.id } }), 0);

  const artist = await createArtist("Baseline Act");
  const aliases = ["Synthetic original alias"];
  await db.artist.update({ where: { id: artist.id }, data: { aliases } });
  await db.lineupEntry.create({
    data: { editionId: scope.editionId, artistId: artist.id, billing: "LINEUP", position: 1 },
  });
  const originalIdentity = { name: artist.name, aliases };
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
  const instrumented = databaseWithReceivedRows(async ([claimed]) => {
    if (!claimed || !("nextRunAt" in claimed)) return;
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
        data: { completeness: "TBA" },
      }),
      db.artist.update({ where: { id: artist.id }, data: changedIdentity }),
      db.lineupEntry.update({
        where: { editionId_artistId: { editionId: scope.editionId, artistId: artist.id } },
        data: { status: "CANCELLED" },
      }),
    ]);
    checkedClaim = true;
  });
  const started = await claimRecipeSourceLease(instrumented, {
    owner,
    ttlMs: 60_000,
    editionId: scope.editionId,
    sourceId: source.id,
  });
  assert(checkedClaim, "the current selection stayed locked while the lease was written");
  assert(started);
  const { lease: leased, pin: oldPin, catalogueContext } = started;
  const announced = {
    artistId: first.id,
    billing: "LINEUP",
    position: 0,
    status: "ANNOUNCED",
    artist: { name: first.name, aliases: [] },
  };
  assert.deepEqual(catalogueContext, {
    version: 3,
    organizerPublicationId: null,
    editionId: scope.editionId,
    festivalId: source.festivalId,
    year: 2027,
    startDate: "2027-07-07",
    endDate: "2027-07-10",
    status: "CONFIRMED",
    completeness: "PARTIAL",
    organizerName: null,
    lineup: [
      announced,
      {
        artistId: artist.id,
        billing: "LINEUP",
        position: 1,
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
  const baselineExpiry = existing.leaseExpiresAt!;
  assert.equal(await renewSourceLease(databaseOf(db), leased, 120_000, oldPin), true);
  const extended = await db.festivalSource.findUniqueOrThrow({ where });
  assert(extended.leaseExpiresAt! > baselineExpiry);
  assert.deepEqual({ ...extended, leaseExpiresAt: baselineExpiry }, existing);
  await select(2);
  await select(1);
  const currentPin = await active();
  assert(currentPin);
  const refreshedOldPin = { ...oldPin, generation: currentPin.generation };
  assert.equal(currentPin.revision, oldPin.revision);
  assert.equal(currentPin.generation, oldPin.generation + 2);
  const transitioned = await db.festivalSource.findUniqueOrThrow({ where });
  assert(transitioned.legacyReviewAfter! >= extended.legacyReviewAfter!);
  assert.deepEqual({ ...transitioned, legacyReviewAfter: extended.legacyReviewAfter }, extended);

  assert.equal(await renewSourceLease(databaseOf(db), leased, 180_000, oldPin), false);
  assert.equal(await renewSourceLease(databaseOf(db), leased, 180_000, refreshedOldPin), false);

  const attempt = { ...leased, now: new Date() };
  assert.equal(
    await completeRecipeSourceLease(
      databaseOf(db),
      { ...attempt, outcome: "success" },
      refreshedOldPin,
    ),
    false,
    "a worker cannot refresh its generation without acquiring a new lease",
  );
  for (const outcome of ["success", "fetch_error"] as const) {
    assert.equal(
      await completeRecipeSourceLease(databaseOf(db), { ...attempt, outcome }, oldPin),
      false,
    );
  }
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), transitioned);

  const replacementOwner = randomUUID();
  await db.festivalSource.update({ where, data: { leaseExpiresAt: new Date(0) } });
  const resumed = await claim(replacementOwner);
  assert(resumed);
  const { attemptId: newAttemptId } = resumed.pin;
  assert.notEqual(newAttemptId, oldPin.attemptId);
  assert.equal(resumed.pin.generation, currentPin.generation);
  const reclaimed = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(
    await completeRecipeSourceLease(
      databaseOf(db),
      { ...attempt, outcome: "success" },
      refreshedOldPin,
    ),
    false,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), reclaimed);
  assert.equal(await renewSourceLease(databaseOf(db), leased, 180_000, oldPin), false);
  assert.equal(
    await renewSourceLease(databaseOf(db), resumed.lease, 180_000, refreshedOldPin),
    false,
  );
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), reclaimed);
  const finish = { ...resumed.lease, now: new Date(), outcome: "success" as const };
  assert.equal(
    await completeRecipeSourceLease(databaseOf(db), finish, {
      ...resumed.pin,
      sourceId: "foreign",
    }),
    false,
  );
  assert.equal(
    await completeRecipeSourceLease(databaseOf(db), finish, { ...resumed.pin, revision: 2 }),
    false,
  );
  assert.equal(await completeRecipeSourceLease(databaseOf(db), finish, refreshedOldPin), false);
  await databaseOf(db).transaction(async (tx) => {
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
  assert.equal(await completeRecipeSourceLease(databaseOf(db), finish, resumed.pin), false);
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
    completeness: "TBA",
    lineup: [
      announced,
      {
        artistId: artist.id,
        billing: "LINEUP",
        position: 1,
        status: "CANCELLED",
        artist: changedIdentity,
      },
    ],
  });
  assert.equal(history[0]?.draft.editionId, scope.editionId);
  assert.deepEqual(history[0]?.draft.binding, makeBinding());
  assert.deepEqual(history[1]?.draft.binding, makeBinding());
  await assert.rejects(
    db.recipeAttemptPin.delete({ where: { id: oldPin.attemptId } }),
    /immutable/,
  );
});

test("due claims use the original time, owner and lease duration", async (t) => {
  await isolateDueSources(t);
  const { source, scope } = await createFixture("claim-options-snapshot");
  const where = { id: source.id };
  const nextRunAt = new Date(Date.now() + 30_000);
  await db.festivalSource.update({
    where,
    data: {
      configurationBackfilledAt: new Date(Date.now() - 5000),
      nextRunAt,
    },
  });
  await selectArchiveProgram(db, scope);
  const owner = randomUUID();
  const early = { owner, now: new Date(nextRunAt.getTime() - 1), ttlMs: 120_000 };
  const scheduled = claimNextDueSource(databaseOf(db), early);
  early.now.setTime(nextRunAt.getTime());
  assert.equal(await scheduled, null);

  const due = { owner, now: new Date(nextRunAt), ttlMs: 120_000 };
  const native = claimNextDueSource(databaseOf(db), due);
  Object.assign(due, { owner: "invalid", ttlMs: 1 });
  due.now.setTime(0);
  const claimed = await native;
  assert(claimed?.kind === "recipe");
  assert.deepEqual(claimed.lease, { id: source.id, owner, updatedAt: nextRunAt });
  const row = await db.festivalSource.findUniqueOrThrow({ where });
  assert.equal(row.leaseOwner, owner);
  assert.equal(row.leaseExpiresAt?.getTime(), nextRunAt.getTime() + 120_000);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), { ...where, owner }), true);
});

test("isolated headliner publication appends without rebilling or queueing provider work", async () => {
  const { edition, source } = await createFixture("headliner-publication");
  await db.lineupEntry.deleteMany({ where: { editionId: edition.id } });
  const rolledBack = new Error("Discard fixture publication");
  const context = await readRecipeCatalogueContext(databaseOf(db), edition.id);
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
        const before = await readRecipeCatalogueContext(await within(tx), edition.id);
        const observedAt = "2026-12-01T10:00:00.000Z";
        const publish = async (artistIds: string[]) =>
          publishReviewedRosterAdditions(await within(tx), {
            editionId: edition.id,
            editionYear: edition.year,
            festivalSlug: source.festivalSlug,
            sourceId: publicationKey,
            headliners: { artistIds, lineupSource: { url: source.url, observedAt } },
            evidence: { fixture: true },
          });
        assert.equal(await publish([]), null);
        assert.deepEqual(await readRecipeCatalogueContext(await within(tx), edition.id), before);
        const publication = await publish([added.id]);
        assert(publication);
        assert.deepEqual(publication.fields, ["headliners"]);
        assert.deepEqual(publication.affectedArtistIds, [added.id]);
        assert.equal(publication.lineupChanged, true);
        assert.equal(publication.playlistRefreshRequested, false);
        const after = await readRecipeCatalogueContext(await within(tx), edition.id);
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
        const [playlistJobs, alerts] = queues;
        assert.deepEqual(await queueSizes(tx), [playlistJobs, alerts + 1]);
        throw rolledBack;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    (error) => error === rolledBack,
  );
  assert.deepEqual(await readRecipeCatalogueContext(databaseOf(db), edition.id), context);
  assert.equal(await db.editionProvenance.count({ where: provenanceWhere }), 0);
  assert.equal(await db.catalogPublication.count({ where: { sourceId: publicationKey } }), 0);
  assert.deepEqual(await queueSizes(db), queues);
});

test("combined reviewed roster additions share one publication and exact notifications", async () => {
  const { edition, source, user, origin } = await createFixture("combined-roster-publication");
  await db.lineupEntry.deleteMany({ where: { editionId: edition.id } });
  const rollback = new Error("Discard combined roster fixture");
  const key = "fixture-reviewed-combined-roster";
  const festivalId = `${source.festivalSlug}:${edition.year}`;
  await assert.rejects(
    db.$transaction(
      async (tx) => {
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
        const baseline = await readRecipeCatalogueContext(await within(tx), edition.id);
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
          publishReviewedRosterAdditions(await within(tx), {
            ...input,
            lineup: { ...lineup, artistIds: [newHeadliner] },
          }),
          /distinct artist IDs/,
        );
        assert.deepEqual(await readRecipeCatalogueContext(await within(tx), edition.id), baseline);
        const result = await publishReviewedRosterAdditions(await within(tx), input);
        assert(result);
        assert.deepEqual(result.fields, ["headliners", "lineup"]);
        assert.deepEqual(result.affectedArtistIds, ids.slice(2).sort());
        assert.equal(result.playlistRefreshRequested, false);
        const current = await readRecipeCatalogueContext(await within(tx), edition.id);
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
  assert.deepEqual((await readRecipeCatalogueContext(databaseOf(db), edition.id)).lineup, []);
});

test("ticket baselines compare exact claim-time values and bounded field provenance", async () => {
  const { edition, origin } = await createFixture("ticket-context");
  const checkedAt = new Date("2026-01-02T00:00:00.000Z");
  const url = origin + "/passes";
  const data = { editionId: edition.id, url, checkedAt, note: "Synthetic evidence" };
  const existing = await db.editionProvenance.create({ data: { ...data, field: "ticketStatus" } });
  const read = (version: 3 | 4) =>
    databaseOf(db).transaction((tx) => readRecipeCatalogueContext(tx, edition.id, version), {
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
  const { festival, edition, user, select, deselect, active } = await createFixture(
    "pending-notification-rollback",
  );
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
  // Seed the durable state left by an earlier publication. The due-worker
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
  await select(1);
  await select(2);
  await select(1);
  assert.equal((await active())?.recipe.revision, 1);
  assert.deepEqual(await getOutbox(), pending);
  assert.deepEqual(
    await db.catalogPublication.findUniqueOrThrow({ where: { id: publication.id } }),
    publication,
  );

  const event = () => db.notificationEvent.findUnique({ where: { dedupeKey } });
  const deliveries = () =>
    db.notificationDelivery.findMany({ where: { event: { dedupeKey }, userId: user.id } });
  await assert.rejects(
    drainIngestionNotificationOutbox(databaseOf(db), {
      afterRecord: async () => {
        throw new Error("fixture drain lost its commit");
      },
    }),
    /fixture drain lost its commit/,
  );
  assert.equal(await event(), null);
  assert.deepEqual(await deliveries(), []);
  assert.deepEqual(await getOutbox(), pending);

  await drainIngestionNotificationOutbox(databaseOf(db));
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
  await deselect(3);
  assert.equal(await active(), null);
  await drainIngestionNotificationOutbox(databaseOf(db));
  assert.deepEqual(await event(), recorded);
  assert.deepEqual(await deliveries(), [sent]);
  assert.deepEqual(await getOutbox(), acknowledged);
  assert.equal(await db.catalogPublication.count({ where: { festivalSlug: festival.slug } }), 1);
  assert.equal(
    await db.catalogPlaylistRefresh.count({ where: { festivalSlug: festival.slug } }),
    0,
  );
});

test("a claimed worker keeps its evidence and stages only for its own live claim", async () => {
  const {
    origin,
    source,
    scope,
    user,
    url,
    page,
    select,
    deselect,
    claim: takeClaim,
  } = await createFixture("recipe-worker");
  await select(1);
  const where = { id: source.id };
  await db.festivalSource.update({
    where,
    data: { consecutiveFailures: 1, lastSuccessAt: new Date("2026-01-01") },
  });
  const claim = await takeClaim();
  assert(claim);
  const pinId = claim.pin.attemptId;
  const before = await db.festivalSource.findUniqueOrThrow({ where });
  const publications = await db.catalogPublication.count();
  const outbox = await db.ingestionNotificationOutbox.count();
  const requests: string[] = [];
  const request = () => async (address: string) => {
    requests.push(address);
    return htmlResponse(page);
  };
  const budget = await createPostgresRecipeOriginBudget(databaseOf(db))(origin);
  assert("finish" in budget);
  try {
    assert.deepEqual(await runClaimedRecipe(databaseOf(db), claim, run, request), {
      status: "deferred",
      denial: { reason: "originBusy", stepId: "entry" },
      failures: [{ reason: "originBusy", stepId: "entry" }],
    });
  } finally {
    await budget.finish();
  }
  const stolen = { ...claim, lease: { ...claim.lease, owner: randomUUID() } };
  await assert.rejects(
    runClaimedRecipe(databaseOf(db), stolen, run, request),
    /attempt is no longer active/,
  );
  assert.equal(await db.importerRecipeCaptureRun.findUnique({ where: { pinId } }), null);
  assert.deepEqual(requests, [], "a stale owner does not acquire or consume origin budget");

  const staged = await runClaimedRecipe(databaseOf(db), claim, run, request);
  assert(staged.status === "staged");
  assert.deepEqual(requests, [url]);
  const { captureId, candidateId } = staged;
  const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({ where: { id: captureId } });
  assert.equal(capture.recordedBy, "runtime:recipe-importer");
  assert.equal(capture.pinId, pinId);
  const candidateWhere = {
    where: { id: candidateId },
    include: { attempt: true, evidence: true, diffs: true, run: true },
  };
  const candidate = await db.ingestionCandidate.findUniqueOrThrow(candidateWhere);
  assert.equal(candidate.attempt.recipeCaptureId, captureId);
  assert.equal(candidate.attempt.httpStatus, null);
  assert.equal(candidate.reviewState, "PENDING");
  assert.equal(candidate.publishable, false);
  assert.deepEqual([candidate.normalized, candidate.evidence, candidate.diffs], [{}, [], []]);
  assert.equal(candidate.run.trigger, run.trigger);
  const audits = await db.adminAuditEntry.findMany({
    where: { action: "ingestion.recipe.stage", target: candidateId },
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actorId, null);
  assert.equal(audits[0].actorLabel, capture.recordedBy);
  assert.deepEqual(audits[0].metadata, {
    captureId,
    attemptPinId: pinId,
    manifestSha256: capture.manifestSha256,
  });
  const worker = { id: pinId, owner: claim.lease.owner, updatedAt: claim.lease.updatedAt };
  const stage = (identity = worker) =>
    stageWorkerRecipeReview(databaseOf(db), { ...run, worker: identity, captureId });
  assert.equal((await stage({ ...worker, owner: randomUUID() })).status, "blocked");
  assert.equal((await stage({ ...worker, id: randomUUID() })).status, "blocked");
  assert.deepEqual(await stage(), { status: "staged", candidateId });

  const key = { id: captureId, actorId: scope.actorId };
  const review = () =>
    databaseOf(db).transaction(
      (tx) => lockRecipeReviewInput(tx, { id: captureId, worker }),
      inSerializable,
    );
  const blocked = (reason: string) => ({ status: "blocked", reason });
  await assert.rejects(
    databaseOf(db).transaction((tx) => lockRecipeReviewInput(tx, key)),
    /serializable/,
  );
  await assert.rejects(
    databaseOf(db).transaction(
      (tx) => lockRecipeReviewInput(tx, { ...key, actorId: user.id }),
      inSerializable,
    ),
    /administrator/,
  );
  const input = await review();
  assert(input.status === "stagingMatch");
  assert.equal(input.attempt.id, pinId);
  assert.equal(input.manifestSha256, capture.manifestSha256);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const selectionLock = db.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "sourceId" FROM "ImporterRecipeActivation" WHERE "sourceId" = ${source.id} FOR UPDATE
    `;
    held.resolve();
    await release.promise;
  });
  try {
    await Promise.race([held.promise, selectionLock]);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '250ms'`;
        return lockRecipeReviewInput(await within(tx), { id: captureId, worker });
      }, inSerializable),
      { sqlState: "55P03" },
    );
  } finally {
    release.resolve();
    await selectionLock;
  }
  const editionWhere = { id: scope.editionId };
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "TBA" } });
  assert.deepEqual(await review(), blocked("catalogueChanged"));
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "PARTIAL" } });
  assert.equal((await review()).status, "stagingMatch");
  for (const [change, restore] of [
    [
      { parserKey: "revised", updatedAt: new Date(before.updatedAt.getTime() + 1) },
      { parserKey: before.parserKey },
    ],
    [{ url: origin + "/moved" }, { url }],
    [{ leaseExpiresAt: new Date(0) }, { leaseExpiresAt: before.leaseExpiresAt }],
  ]) {
    await db.festivalSource.update({ where, data: { updatedAt: before.updatedAt, ...change } });
    assert.equal((await review()).status, "blocked");
    await db.festivalSource.update({ where, data: { ...restore, updatedAt: before.updatedAt } });
  }
  assert.equal((await review()).status, "stagingMatch");
  assert.deepEqual(await db.festivalSource.findUniqueOrThrow({ where }), before);
  assert.equal(await db.catalogPublication.count(), publications);
  assert.equal(await db.ingestionNotificationOutbox.count(), outbox);

  await deselect(1);
  await select(1);
  assert.deepEqual(await review(), blocked("attemptNotCurrent"));
  assert.deepEqual(await stage(), blocked("attemptNotCurrent"));
  assert.deepEqual(await db.ingestionCandidate.findUniqueOrThrow(candidateWhere), candidate);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), claim.lease), true);
});

const failedProgram = { status: "failed", reason: "executionFailed" } as const;

/** What a worker stores for a page that its program could not read. */
function workerCapture(url: string, observedAt: string, body: string) {
  const captures = [{ url, format: "html" as const, observedAt, body }];
  const [requestedUrl, finalUrl, contentType] = [url, url, "text/html"];
  const receipt: Parameters<typeof storeWorkerRecipeCaptures>[4][number] = {
    requestedUrl,
    finalUrl,
    redirects: [],
    status: 200,
    contentType,
  };
  return [captures, [receipt], { result: failedProgram, outcome: failedProgram }] as const;
}

test("stored captures belong to one live claim and stay readable only while they are exact", async () => {
  const { source, url, select, deselect, claim } = await createFixture("attempt-capture");
  await select(1);
  const started = await claim();
  assert(started);
  const { lease, pin } = started;
  const attempt = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  const key = { sourceId: source.id, revision: 1 };
  const now = lease.updatedAt.toISOString();
  const store = (identity = attempt, observedAt = now) => {
    const [captures, receipts, program] = workerCapture(url, observedAt, "Écho 🎶 \uFFFD");
    return storeWorkerRecipeCaptures(databaseOf(db), key, captures, identity, receipts, program);
  };
  for (const identity of [
    { ...attempt, id: randomUUID() },
    { ...attempt, owner: randomUUID() },
    { ...attempt, updatedAt: new Date(0) },
  ])
    await assert.rejects(store(identity), /no longer active/);
  const tooEarly = new Date(lease.updatedAt.getTime() - 1).toISOString();
  await assert.rejects(store(attempt, tooEarly), /predate the recipe claim/);
  const runs = { where: { sourceId: source.id, pinId: { not: null } } };
  assert.equal(await db.importerRecipeCaptureRun.count(runs), 0);

  // A buffer owner may replace the body during a database round trip.
  const [captures, receipts, program] = workerCapture(url, now, "Écho 🎶 \uFFFD");
  const [document] = captures;
  const inputs = [{ ...document }];
  const replacing = databaseWithReceivedRows(() => {
    inputs[0].body = "Replaced";
  });
  const stored = await storeWorkerRecipeCaptures(
    replacing,
    key,
    inputs,
    attempt,
    receipts,
    program,
  );
  assert.equal(inputs[0].body, "Replaced");
  const read = () =>
    databaseOf(db).transaction(
      (tx) => readWorkerProgramCaptures(tx, stored.id, attempt, new Date().toISOString()),
      inRepeatableRead,
    );
  const capture = await read();
  assert(capture.status === "verified");
  assert.deepEqual(capture.captures, captures);
  assert.deepEqual(capture.programOutcome, failedProgram);
  await assert.rejects(store(), /unique constraint/);

  const position = { runId: stored.id, position: 0 };
  const body = await db.importerRecipeCaptureBody.findUniqueOrThrow({
    where: { runId_position: position },
  });
  await assert.rejects(
    db.importerRecipeCaptureBody.update({
      where: { runId_position: position },
      data: { body: Buffer.from([255]) },
    }),
    /cannot be changed/,
  );
  await db.importerRecipeCaptureBody.delete({ where: { runId_position: position } });
  assert.deepEqual(await read(), { status: "unavailable", reason: "missingDocument" });
  // A damaged restore, not an ordinary storage path.
  await db.importerRecipeCaptureBody.create({ data: { ...position, body: Buffer.from([255]) } });
  assert.equal((await read()).status, "invalid");
  await db.importerRecipeCaptureBody.delete({ where: { runId_position: position } });
  await db.importerRecipeCaptureBody.create({ data: { ...position, body: body.body } });
  assert.equal((await read()).status, "verified");

  await deselect(1);
  await select(1);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), lease), true);
  const next = await claim();
  assert(next);
  const { updatedAt, owner } = next.lease;
  await assert.rejects(store({ id: attempt.id, owner, updatedAt }), /no longer active/);
  await db.$executeRaw`
    UPDATE "FestivalSource" SET "leaseExpiresAt" = clock_timestamp() AT TIME ZONE 'UTC' - interval '1 second'
    WHERE id = ${source.id}
  `;
  await assert.rejects(
    store({ id: next.pin.attemptId, owner, updatedAt }, updatedAt.toISOString()),
    /no longer active/,
  );
  assert.equal(await db.importerRecipeCaptureRun.count(runs), 1);
});

/** A database that hands the rows of each raw query in a transaction to `received` first. */
function databaseWithReceivedRows(received: (rows: object[]) => void | Promise<void>): Database {
  const replace = <Target extends object>(target: Target, method: keyof Target, own: unknown) =>
    new Proxy(target, {
      get: (known, name) => (name === method ? own : Reflect.get(known, name, known)),
    });
  const database = databaseOf(db);
  const transaction: Database["transaction"] = (run, options) =>
    database.transaction((tx) => {
      const query = async (plan: Parameters<typeof tx.query>[0]) => {
        const rows = await tx.query(plan);
        await received(rows as object[]);
        return rows;
      };
      return run(replace(tx, "query", query));
    }, options);
  return replace(database, "transaction", transaction);
}

/** Store old payloads directly, so that a fixture does not send them over the client. */
async function storeOldRuns(sourceId: string, runs: number, bodyBytes: number, expiresAt: Date) {
  const recordedAt = new Date(expiresAt.getTime() - 3_600_000);
  await db.$executeRaw`
    WITH runs AS (
      INSERT INTO "ImporterRecipeCaptureRun"
        (id, "sourceId", revision, "recordedBy", "recordedAt", "expiresAt", manifest, "manifestSha256")
      SELECT gen_random_uuid()::text, ${sourceId}, 1, 'fixture', ${recordedAt}, ${expiresAt},
        '{}'::jsonb, repeat('0', 64)
      FROM generate_series(1, ${runs}::integer)
      RETURNING id
    )
    INSERT INTO "ImporterRecipeCaptureBody" ("runId", position, body)
    SELECT id, 0, convert_to(repeat('a', ${bodyBytes}::integer), 'UTF8') FROM runs
  `;
}

test("the shared capture quota counts expired bodies and fences concurrent writes", async (t) => {
  await isolateDueSources(t);
  const MiB = 1024 * 1024;
  const fixtures = [
    await createFixture("quota-first"),
    await createFixture("quota-second"),
    await createFixture("quota-other"),
  ];
  const sourceId = { in: fixtures.map(({ source }) => source.id) };
  t.after(async () => {
    // A failed assertion must not exhaust the shared budget for later tests.
    await db.festivalSource.updateMany({ where: { id: sourceId }, data: { enabled: false } });
    await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId } } });
  });
  await db.importerRecipeCaptureBody.deleteMany();
  for (const { select } of fixtures) await select(1);
  const other = fixtures[2].source.id;
  // Leave the room of one body. The payloads are expired, but their bytes still count.
  const [{ bytes }] = await db.$queryRaw<{ bytes: bigint }[]>`
    SELECT COALESCE(sum(GREATEST(octet_length(body), 32768)), 0)::bigint AS bytes
    FROM "ImporterRecipeCaptureBody"
  `;
  const free = CAPTURE_QUOTA_BYTES - Number(bytes) - 2 * MiB;
  await storeOldRuns(other, Math.ceil(free / (MiB / 2)), MiB / 2, new Date("2026-12-02"));

  const claims = [await fixtures[0].claim(), await fixtures[1].claim()];
  const write = (index: 0 | 1, database = databaseOf(db)) => {
    const claimed = claims[index];
    assert(claimed);
    const { source, url } = fixtures[index];
    const { owner, updatedAt } = claimed.lease;
    const [captures, receipts, program] = workerCapture(
      url,
      updatedAt.toISOString(),
      "a".repeat(1.5 * MiB),
    );
    return storeWorkerRecipeCaptures(
      database,
      { sourceId: source.id, revision: 1 },
      captures,
      { id: claimed.pin.attemptId, owner, updatedAt },
      receipts,
      program,
    );
  };
  // Both writers must read the free room before either inserts.
  const gate = Promise.withResolvers<void>();
  let reads = 0;
  const gated = databaseWithReceivedRows(async ([row]) => {
    if (!("sourceCharged" in row)) return;
    if (++reads === 2) gate.resolve();
    await gate.promise;
  });
  const writes = await Promise.allSettled([
    write(0, gated).finally(() => gate.resolve()),
    write(1, gated).finally(() => gate.resolve()),
  ]);
  assert.equal(reads, 2);
  assert.equal(writes.filter(({ status }) => status === "fulfilled").length, 1);
  const lost = writes.findIndex(({ status }) => status === "rejected") as 0 | 1;
  assert(isPrismaSerializationConflict((writes[lost] as PromiseRejectedResult).reason));
  await assert.rejects(write(lost), /capture storage quota/i);

  // The due worker keeps the failure history, waits and lets the next source run.
  const claimed = claims[lost];
  assert(claimed);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), claimed.lease), true);
  const winner = claims[lost === 0 ? 1 : 0];
  assert(winner && (await releaseOwnedSourceLease(databaseOf(db), winner.lease)));
  await db.festivalSource.updateMany({ where: { id: sourceId }, data: { nextRunAt: null } });
  const [first, second] = fixtures;
  await db.festivalSource.update({
    where: { id: first.source.id },
    data: { nextRunAt: new Date(0) },
  });
  await db.festivalSource.update({
    where: { id: second.source.id },
    data: { nextRunAt: new Date(1000) },
  });
  await db.festivalSource.update({ where: { id: other }, data: { enabled: false } });
  const next = () =>
    claimNextDueSource(databaseOf(db), { owner: randomUUID(), now: new Date(), ttlMs: 120_000 });
  const oldest = await next();
  assert(oldest?.kind === "recipe" && oldest.lease.id === first.source.id);
  await storeOldRuns(other, 4, MiB / 2, new Date("2026-12-02"));
  assert.deepEqual(
    await executeDueRecipe(databaseOf(db), oldest, run, () => async () => htmlResponse(first.page)),
    { status: "deferred", reason: "captureQuota" },
  );
  const waiting = await db.festivalSource.findUniqueOrThrow({ where: { id: first.source.id } });
  assert.equal(waiting.leaseOwner, null);
  assert.equal(waiting.consecutiveFailures, 0);
  assert(waiting.nextRunAt && waiting.nextRunAt > new Date());
  const following = await next();
  assert(following?.kind === "recipe" && following.lease.id === second.source.id);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), following.lease), true);
});

test("an idle due invocation prunes only expired bodies in a bounded batch", async (t) => {
  await isolateDueSources(t);
  const { source, select } = await createFixture("native-retention");
  await select(1);
  const ownBodies = { where: { run: { sourceId: source.id } } };
  const live = await db.importerRecipeCaptureBody.count(ownBodies);
  await db.festivalSource.update({ where: { id: source.id }, data: { enabled: false } });
  await storeOldRuns(source.id, 34, 1, new Date(Date.now() - 45_000));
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
  for (const purged of [32, 2]) {
    const [{ due }] = await db.$queryRaw<{ due: number }[]>`
      SELECT count(*)::integer AS due FROM "ImporterRecipeCaptureBody" body
      JOIN "ImporterRecipeCaptureRun" run ON run.id = body."runId"
      WHERE run."expiresAt" <= (statement_timestamp() AT TIME ZONE 'UTC')
    `;
    assert.equal(due, purged === 32 ? 34 : 2);
    assert.equal(JSON.parse((await cli()).stdout).status, "NO_DUE_SOURCES");
  }
  assert.equal(await bodyCount(), before - 34);
  assert.equal(await db.importerRecipeCaptureRun.count(), runs);
  assert.equal(await db.adminAuditEntry.count(), audit);
  assert.equal(await db.importerRecipeCaptureBody.count(ownBodies), live);
});

test("recipe rejection and stale supersession retain immutable exact-intent receipts", async () => {
  const {
    source,
    scope,
    user,
    page,
    select,
    deselect,
    claim: takeClaim,
  } = await createFixture("recipe-rejection");
  await select(1);
  const stage = async () => {
    const claim = await takeClaim();
    assert(claim);
    const staged = await runClaimedRecipe(
      databaseOf(db),
      claim,
      run,
      () => async () => htmlResponse(page),
    );
    assert(staged.status === "staged");
    const { captureId, candidateId } = staged;
    const { manifestSha256 } = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: captureId },
    });
    return {
      claim,
      input: {
        candidateId,
        captureId,
        manifestSha256,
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
    inspectStagedRecipeReview(databaseOf(db), { candidateId, actorId });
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
  await assert.rejects(
    rejectRecipeReview(databaseOf(db), { ...input, actorId: user.id }),
    /administrator/,
  );
  assert.deepEqual(
    await rejectRecipeReview(databaseOf(db), { ...input, candidateId: randomUUID() }),
    {
      status: "blocked",
      reason: "candidateNotPending",
    },
  );
  assert.deepEqual(
    await rejectRecipeReview(databaseOf(db), { ...input, manifestSha256: "f".repeat(64) }),
    {
      status: "blocked",
      reason: "captureMismatch",
    },
  );
  const editionWhere = { id: scope.editionId };
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "TBA" } });
  assert.deepEqual(await inspect(), {
    status: "pendingBlocked",
    captureId: input.captureId,
    reason: "catalogueChanged",
  });
  assert.deepEqual(await rejectRecipeReview(databaseOf(db), input), {
    status: "blocked",
    reason: "catalogueChanged",
  });
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "PARTIAL" } });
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
      rejectRecipeReview(databaseOf(db), input),
      /fixture recipe rejection audit unavailable/,
    );
  } finally {
    await db.$executeRaw`DROP TRIGGER IF EXISTS fail_fixture_recipe_rejection ON "AdminAuditEntry"`;
    await db.$executeRaw`DROP FUNCTION fail_fixture_recipe_rejection()`;
  }
  assert.equal((await db.ingestionCandidate.findUniqueOrThrow({ where })).reviewState, "PENDING");
  assert.equal(await db.adminAuditEntry.count({ where: decisionAudits }), 0);

  const concurrent = await Promise.allSettled([
    rejectRecipeReview(databaseOf(db), input),
    rejectRecipeReview(databaseOf(db), input),
  ]);
  const first = await rejectRecipeReview(databaseOf(db), input);
  assert(first.status === "rejected");
  assert(
    concurrent.some(
      (result) => result.status === "fulfilled" && result.value.status === "rejected",
    ),
  );
  for (const result of concurrent) {
    if (result.status === "fulfilled") assert.deepEqual(result.value, first);
    else assert(isPrismaSerializationConflict(result.reason));
  }
  assert.deepEqual(await rejectRecipeReview(databaseOf(db), input), first);
  const { lease, pin } = claim;
  const worker = { id: pin.attemptId, owner: lease.owner, updatedAt: lease.updatedAt };
  assert.deepEqual(
    await stageWorkerRecipeReview(databaseOf(db), { ...run, worker, captureId: input.captureId }),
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
    assert.deepEqual(await rejectRecipeReview(databaseOf(db), { ...input, ...change }), {
      status: "blocked",
      reason: "decisionConflict",
    });
  }
  const otherAdmin = await db.user.create({
    data: { role: "ADMIN", email: `recipe-other-admin-${randomUUID()}@example.test` },
  });
  await db.ingestionCandidate.update({ where, data: { reviewActor: otherAdmin.id } });
  try {
    assert.deepEqual(await inspect(), { status: "invalid" });
    assert.deepEqual(await rejectRecipeReview(databaseOf(db), input), {
      status: "blocked",
      reason: "decisionConflict",
    });
  } finally {
    await db.ingestionCandidate.update({ where, data: { reviewActor: input.actorId } });
  }
  assert.deepEqual(await rejectRecipeReview(databaseOf(db), { ...input, actorId: otherAdmin.id }), {
    status: "blocked",
    reason: "decisionConflict",
  });

  const decidable = async () =>
    (await listPendingRecipeCandidates(databaseOf(db), scope)).map((item) => [
      item.id,
      item.decidable,
    ]);
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), claim.lease), true);
  const older = await stage();
  const olderId = older.input.candidateId;
  assert.deepEqual(await decidable(), [[olderId, true]]);
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "TBA" } });
  assert.deepEqual(await decidable(), [[olderId, false]]);
  await db.festivalEdition.update({ where: editionWhere, data: { completeness: "PARTIAL" } });
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), older.claim.lease), true);
  const next = await stage();
  // The newer check of the same selection leaves the older candidate without any decision.
  assert.deepEqual(await decidable(), [
    [next.input.candidateId, true],
    [olderId, false],
  ]);
  assert.equal((await rejectRecipeReview(databaseOf(db), older.input)).status, "blocked");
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
    supersedeRecipeReview(databaseOf(db), {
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
  await deselect(1);
  await select(1);
  assert.deepEqual(await decidable(), [
    [next.input.candidateId, true],
    [olderId, true],
  ]);
  assert.deepEqual(await inspect(next.input.candidateId), {
    status: "pendingBlocked",
    captureId: next.input.captureId,
    reason: "attemptNotCurrent",
    supersession: lineage,
  });
  assert.deepEqual(await rejectRecipeReview(databaseOf(db), next.input), {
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
  assert.equal(await releaseOwnedSourceLease(databaseOf(db), next.claim.lease), true);
  await dropCaptureBodies(db, next.input.captureId);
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
  await deselect(3);
  assert.deepEqual(await close(), closed);
  await dropCaptureBodies(db, input.captureId);
  assert.deepEqual(await inspect(), rejected);
  assert.deepEqual(await rejectRecipeReview(databaseOf(db), input), first);
  await assert.rejects(
    rejectRecipeReview(databaseOf(db), { ...input, actorId: user.id }),
    /administrator/,
  );
  assert.equal(await db.adminAuditEntry.count({ where: decisionAudits }), 1);
  assert.equal(await db.catalogPublication.count(), publicationCount);
  assert.equal(await db.ingestionNotificationOutbox.count(), outboxCount);
});

test("a program line-up review appends only the exact approved existing artist IDs", async (t) => {
  const { edition, source, scope, user, makeBinding, makePage, makeProgram, ...fixture } =
    await createFixture("approve-lineup");
  const where = { id: source.id };
  t.after(() => db.festivalSource.update({ where, data: { enabled: false } }));
  await db.lineupEntry.deleteMany({ where: { editionId: edition.id } });
  const artist = (name: string) => fixture.createArtist(name, true);
  const featured = await artist("Featured Fixture");
  const regular = await artist("Existing Fixture");
  const cancelled = await artist("Cancelled Fixture");
  const added = await artist("New Fixture");
  const second = await artist("Earlier Alphabetic Fixture");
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
      { editionId: edition.id, artistId: featured.id, billing: "LINEUP", position: 0 },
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
  const body = makePage(featured, added, second);
  await selectProgram(
    db,
    scope,
    { binding: makeBinding(), recipe: makeProgram() },
    body,
    authority,
  );
  const stage = async () => {
    const claim = await fixture.claim();
    assert(claim);
    const result = await runClaimedRecipe(databaseOf(db), claim, run, () => async (url) => {
      assert.equal(url, source.url);
      return htmlResponse(body);
    });
    assert(result.status === "staged");
    await executeDueRecipe(databaseOf(db), claim, run, () => {
      assert.fail("sealed lineup does not reacquire on completion");
    });
    const pending = await inspectStagedRecipeReview(databaseOf(db), {
      candidateId: result.candidateId,
      actorId: scope.actorId,
    });
    assert(pending.status === "pendingMatch");
    assert.equal(pending.observationPreview.review.length, 3);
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
    const [found] = await inspectRecipeLineupIdentities(databaseOf(db), scope.actorId, [id]);
    assert(found);
    return { artistId: id, billingText, identitySha256: found.identitySha256 };
  };
  const artists = [
    await identity(featured.id, featured.name),
    await identity(second.id, second.name),
    await identity(added.id, added.name),
  ];
  const { observedAt, keys: pending } = await stage();
  const input = { ...pending, actorId: scope.actorId, artists };
  const lockCandidate = (keys: typeof pending, actorId = scope.actorId) =>
    databaseOf(db).transaction((tx) => lockCompletedRecipeCandidate(tx, { ...keys, actorId }), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  const preflight = await lockCandidate(pending);
  assert.equal(preflight.status, "applicationMatch");
  if (preflight.status !== "applicationMatch")
    assert.fail("Expected the exact completed candidate");
  assert.deepEqual(
    preflight.observationPreview.batch.observations.map(({ kind }) => kind),
    ["artist", "artist", "artist"],
  );
  await assert.rejects(lockCandidate(pending, user.id), /administrator/);
  assert.deepEqual(await lockCandidate({ ...pending, manifestSha256: "0".repeat(64) }), {
    status: "blocked",
    reason: "captureMismatch",
  });
  assert.deepEqual(await lockCandidate({ ...pending, candidateId: randomUUID() }), {
    status: "blocked",
    reason: "candidateNotPending",
  });
  const mixedIntent = { ...input, ticketStatus: "available", ticketsUrl: source.url };
  await assert.rejects(
    async () => approveRecipeLineup(databaseOf(db), mixedIntent),
    /Unrecognized keys?.*ticketStatus/,
  );
  assert.equal((await inspectStagedRecipeReview(databaseOf(db), input)).status, "pendingMatch");
  assert.deepEqual(await unrelatedFacts(), initialFacts);
  const health = await db.festivalSource.findUniqueOrThrow({ where });
  const jobs = () =>
    Promise.all([db.catalogPlaylistRefresh.count(), db.ingestionNotificationOutbox.count()]);
  const [playlistJobs, alerts] = await jobs();
  const blocked = (reason: string) => ({ status: "blocked", reason });
  await assert.rejects(
    inspectRecipeLineupIdentities(databaseOf(db), user.id, [added.id]),
    /administrator/,
  );
  await assert.rejects(
    approveRecipeLineup(databaseOf(db), { ...input, actorId: user.id }),
    /administrator/,
  );
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), { ...input, artists: [artists[0]] }),
    blocked("intentMismatch"),
  );
  const wrongArtist = await identity(regular.id, added.name);
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), {
      ...input,
      artists: [artists[0], artists[1], wrongArtist],
    }),
    blocked("rosterIdentityNotEstablished"),
  );
  const identityKey = { artistId_provider: { artistId: added.id, provider: "spotify" } };
  const { externalId } = await db.artistIdentity.findUniqueOrThrow({ where: identityKey });
  await db.artistIdentity.update({
    where: identityKey,
    data: { externalId: "changed-identity" },
  });
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), input),
    blocked("artistIdentityChanged"),
  );
  await db.artistIdentity.update({ where: identityKey, data: { externalId } });
  await db.festivalEdition.update({
    where: { id: edition.id },
    data: { finalLineupFingerprint: "locked" },
  });
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), input),
    blocked("finalLineupRequiresReview"),
  );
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
    await assert.rejects(
      approveRecipeLineup(databaseOf(db), input),
      /fixture lineup approval failure/,
    );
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
    await approveRecipeLineup(databaseOf(db), input);
    throw new Error("Fixture transport lost the committed approval response");
  }, /Fixture transport lost the committed approval response/);
  const committed = await inspectStagedRecipeReview(databaseOf(db), input);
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
  assert.deepEqual(await unrelatedFacts(), {
    ...initialFacts,
    sourceUpdatedAt: new Date(observedAt),
  });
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
  const noop = await approveRecipeLineup(databaseOf(db), repeated);
  assert(noop.status === "approved" && noop.publicationId === null);
  assert.deepEqual(await approveRecipeLineup(databaseOf(db), repeated), noop);
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), {
      ...repeated,
      artists: [artists[0], artists[2], artists[1]],
    }),
    blocked("decisionConflict"),
  );
  assert.deepEqual(await roster(), after);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: noop.auditId } });
  const receipt = audit.metadata as { lineup: { evidence: { valueLocation: string } }[] };
  assert.equal(new Set(receipt.lineup.map(({ evidence }) => evidence.valueLocation)).size, 3);
  // Both new acts alert the followers of the festival once and share one playlist refresh.
  const afterJobs = [playlistJobs + 1, alerts + 2];
  assert.deepEqual(await jobs(), afterJobs);
  assert.deepEqual(await provenance(), recordedProvenance);

  const stale = { ...input, ...(await stage()).keys };
  const featuredRow = { editionId_artistId: { editionId: edition.id, artistId: featured.id } };
  await db.lineupEntry.update({ where: featuredRow, data: { position: 2 } });
  assert.deepEqual(await approveRecipeLineup(databaseOf(db), stale), blocked("catalogueChanged"));
  await db.lineupEntry.update({ where: featuredRow, data: { position: 0 } });
  await db.lineupEntry.update({
    where: { editionId_artistId: { editionId: edition.id, artistId: added.id } },
    data: { status: "CANCELLED" },
  });
  assert.deepEqual(await approveRecipeLineup(databaseOf(db), stale), blocked("catalogueChanged"));
  assert.deepEqual(
    await approveRecipeLineup(databaseOf(db), { ...input, ...(await stage()).keys }),
    blocked("cancelledArtist"),
  );

  // The committed response was not delivered to the caller. A selection rollback
  // must not erase the decision or turn an exact retry into a second publication.
  await fixture.deselect(1);
  assert.equal((await dropCaptureBodies(db, input.captureId)).count, 2);
  const afterRollback = await roster();
  assert.equal(afterRollback.find(({ artistId }) => artistId === added.id)?.status, "CANCELLED");
  assert.deepEqual(await approveRecipeLineup(databaseOf(db), input), applied);
  assert.equal((await inspectStagedRecipeReview(databaseOf(db), input)).status, "approved");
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
  assert.deepEqual(await jobs(), afterJobs);
});

test("a program continues the source order that a declarative predecessor published", async () => {
  const { source, scope, first, createArtist, makeBinding, page, makeProgram, ...fixture } =
    await createFixture("declarative-order");
  const added = await createArtist("Second Act", true);
  const body = fixture.makePage(added, first);
  const draft = { binding: makeBinding(), recipe: makeProgram() };
  await selectProgram(db, scope, draft, page, authority);
  const review = async () => {
    const claim = await fixture.claim();
    assert(claim);
    const staged = await runClaimedRecipe(
      databaseOf(db),
      claim,
      run,
      () => async () => htmlResponse(body),
    );
    assert(staged.status === "staged");
    await executeDueRecipe(databaseOf(db), claim, run, () =>
      assert.fail("a sealed run is not fetched again"),
    );
    const { candidateId, captureId } = staged;
    const { manifestSha256 } = await db.importerRecipeCaptureRun.findUniqueOrThrow({
      where: { id: captureId },
    });
    const [identity] = await inspectRecipeLineupIdentities(databaseOf(db), scope.actorId, [
      added.id,
    ]);
    const artists = [
      { artistId: added.id, billingText: added.name, identitySha256: identity.identitySha256 },
      { artistId: first.id, billingText: first.name, identitySha256: null },
    ];
    const intent = { candidateId, captureId, manifestSha256, artists };
    return {
      intent,
      decision: await approveRecipeLineup(databaseOf(db), { ...intent, actorId: scope.actorId }),
    };
  };
  const published = await review();
  assert(published.decision.status === "approved" && published.decision.publicationId);
  const { candidateId, captureId } = published.intent;
  const candidate = await db.ingestionCandidate.findUniqueOrThrow({
    where: { id: candidateId },
    include: { attempt: true },
  });
  const capture = await db.importerRecipeCaptureRun.findUniqueOrThrow({
    where: { id: captureId },
    include: { pin: true },
  });
  const audit = await db.adminAuditEntry.findUniqueOrThrow({
    where: { id: published.decision.auditId },
  });
  const publication = await db.catalogPublication.findUniqueOrThrow({
    where: { id: published.decision.publicationId },
  });

  /** Store the same decision as a review of a declarative run left it. */
  const storePredecessor = async (revision: number, path: string) => {
    const ids = {
      candidate: randomUUID(),
      attempt: randomUUID(),
      capture: randomUUID(),
      pin: randomUUID(),
      audit: randomUUID(),
      publication: randomUUID(),
    };
    const rename = (value: unknown) =>
      JSON.parse(
        [
          [candidateId, ids.candidate],
          [captureId, ids.capture],
          [capture.pinId!, ids.pin],
          [publication.id, ids.publication],
        ].reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(value)),
      );
    const recipe = { version: 1, recipeId: "retired", revision, steps: [] };
    await db.importerRecipeDraft.create({
      data: {
        sourceId: source.id,
        editionId: scope.editionId,
        revision,
        binding: makeBinding(1, path),
        recipe,
      },
    });
    const { pin, ...captureRow } = capture;
    assert(pin);
    await db.recipeAttemptPin.create({ data: { ...pin, id: ids.pin, revision } as never });
    await db.importerRecipeCaptureRun.create({
      data: { ...captureRow, id: ids.capture, pinId: ids.pin, revision, manifest: {} },
    });
    const { attempt, ...candidateRow } = candidate;
    await db.ingestionAttempt.create({
      data: { ...attempt, id: ids.attempt, recipeCaptureId: ids.capture } as never,
    });
    await db.ingestionCandidate.create({
      data: { ...candidateRow, id: ids.candidate, attemptId: ids.attempt } as never,
    });
    await db.catalogPublication.create({
      data: {
        ...rename(publication),
        createdAt: new Date(publication.createdAt.getTime() + revision),
      },
    });
    await db.adminAuditEntry.create({ data: { ...rename(audit), id: ids.audit } });
  };
  await storePredecessor(5, "/edition");
  const repeated = (await review()).decision;
  assert(repeated.status === "approved" && repeated.publicationId === null);
  await storePredecessor(6, "/another-page");
  assert.deepEqual((await review()).decision, {
    status: "blocked",
    reason: "scopedLineupOrderEvidenceInvalid",
  });
});

test("native due dispatch defers a paused origin, stages an exact attempt and backs off stale selection", async (t) => {
  await isolateDueSources(t);
  const { origin, source, scope, page, select } = await createFixture("native-dispatch");
  const selection = await select(1);
  const where = { id: source.id };
  const lastSuccessAt = new Date("2026-01-01");
  const failureStartedAt = new Date();
  const due = new Date(Date.now() - 10_000);
  await db.festivalSource.update({
    where,
    data: {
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

  const busy = await createPostgresRecipeOriginBudget(databaseOf(db))(origin);
  assert("finish" in busy);
  try {
    const claim = await claimNextDueSource(databaseOf(db), options());
    assert(claim?.kind === "recipe");
    assert.deepEqual(
      await executeDueRecipe(
        databaseOf(db),
        claim,
        { trigger: "SCHEDULE", sourceCommit: "fixture" },
        () => {
          return async () => {
            assert.fail("busy origin cannot acquire a document");
          };
        },
      ),
      { status: "deferred", reason: "originBusy" },
    );
    assert((await dbClock()).nextRunAt! > new Date());
  } finally {
    await busy.finish();
  }
  const pause = await createPostgresRecipeOriginBudget(databaseOf(db))(origin);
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
  assert.equal(await claimNextDueSource(databaseOf(db), options()), null);

  await db.importerRecipeOriginBudget.delete({ where: { origin } });
  await db.festivalSource.update({ where, data: { nextRunAt: due } });
  const claim = await claimNextDueSource(databaseOf(db), options());
  assert(claim?.kind === "recipe");
  const seen: string[] = [];
  assert.deepEqual(
    await executeDueRecipe(
      databaseOf(db),
      claim,
      { trigger: "SCHEDULE", sourceCommit: "fixture" },
      () => async (url) => {
        seen.push(url);
        return htmlResponse(page);
      },
    ),
    { status: "reviewPending" },
  );
  assert.deepEqual(seen, [source.url]);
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
    ["parser_error", () => htmlResponse("<h1>Line-up 2026</h1>")],
    [
      "parser_error",
      () => htmlResponse("<!doctype html><title>Verify your browser</title><p>Please wait</p>"),
    ],
  ] as const) {
    await db.festivalSource.update({ where, data: { nextRunAt: due } });
    const retry = await claimNextDueSource(databaseOf(db), options());
    assert(retry?.kind === "recipe");
    assert.deepEqual(
      await executeDueRecipe(
        databaseOf(db),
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
  await db.festivalSource.update({ where: peerWhere, data: { nextRunAt: new Date() } });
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
  assert.equal(await peer.active(), null);
  assert.equal(
    (await db.importerRecipeActivation.findUniqueOrThrow({ where: { sourceId: source.id } }))
      .generation,
    selection.generation,
  );
  assert.equal(await claimNextDueSource(databaseOf(db), options()), null);
});

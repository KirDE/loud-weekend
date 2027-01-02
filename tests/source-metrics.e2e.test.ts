import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { db } from "./support/db.ts";
import { claimRecipeSourceLease } from "../lib/ingestion/lease.ts";
import { PROGRAM_PAGE_BYTES } from "../lib/ingestion/program-budgets.ts";
import { RecipeSelectionConflictError } from "../lib/ingestion/recipes/activation.ts";
import { METRICS_RETENTION_MS } from "../lib/ingestion/recipes/attempt-cost.ts";
import { RECIPE_WORKER_LABEL } from "../lib/ingestion/recipes/capture-store.ts";
import {
  RecipeAdministratorRequiredError,
  loadApplicableStoredRecipeDraft,
  registerRecipeDraft,
} from "../lib/ingestion/recipes/drafts.ts";
import { executeDueRecipe } from "../lib/ingestion/recipes/due-worker.ts";
import { recipeSelectionAction } from "../lib/ingestion/recipes/program-selection.ts";
import { lineupApprovalAction } from "../lib/ingestion/recipes/review-receipt.ts";
import { inspectProgramShadow } from "../lib/ingestion/recipes/shadow.ts";
import {
  recipeSourceAuthorityAction,
  recipeSourceAuthorityKey,
} from "../lib/ingestion/recipes/source-authority.ts";
import { sourceRegisterAction } from "../lib/ingestion/recipes/source-move.ts";
import { recordSourceMaintenance } from "../lib/ingestion/source-maintenance.ts";
import { metricsWindow, readSourceMetrics } from "../lib/ingestion/source-metrics-store.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { linkedLineupProgram } from "./support/linked-lineup-program.ts";
import { selectProgram } from "./support/program-selection.ts";
import { sourceCheckedAt } from "./support/source-check.ts";
import { databaseOf } from "./support/prisma-client.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const sourceIds: string[] = [];
test.after(async () => {
  // Drafts, claims and audits are immutable, so the sources stay disabled in the disposable database.
  const own = { in: sourceIds };
  await db.festivalSource.updateMany({ where: { id: own }, data: { enabled: false } });
  await db.importerRecipeCaptureBody.deleteMany({ where: { run: { sourceId: own } } });
  await db.$disconnect();
});

const hour = 3_600_000;
const now = new Date();
const ago = (hours: number) => new Date(now.getTime() - hours * hour);

type Page = (url: string) => Promise<Response>;

const continuationText = "More artists will be announced.";

/** One source of a current edition, whose program reads the line-up of `body`. Only a selected one runs. */
async function fixture({ selected = false } = {}) {
  const slug = `metrics-${randomUUID()}`;
  const url = `https://${slug}.example.test/`;
  const actor = await db.user.create({ data: { email: `${slug}@example.test`, role: "ADMIN" } });
  const { id: festivalId } = await db.festival.create({
    data: {
      slug,
      name: "Metrics fixture",
      country: "Germany",
      countryCode: "DE",
      genres: [],
      officialUrl: url,
    },
  });
  const { id: editionId } = await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2027,
      startDate: new Date("2027-07-07"),
      endDate: new Date("2027-07-10"),
      status: "PARTIAL",
      completeness: "PARTIAL",
      recordState: "CURRENT",
      ticketStatus: "UNKNOWN",
      sourceUpdatedAt: new Date(0),
    },
  });
  const { id: sourceId } = await db.festivalSource.create({
    data: {
      festivalId,
      festivalSlug: slug,
      editionId,
      editionYear: 2027,
      url,
      strategies: ["manual_review"],
      parserKey: "manual_review",
      refreshPolicy: "daily",
      cadenceSeconds: 86400,
      enabled: true,
      configurationBackfilledAt: now,
      nextRunAt: now,
    },
  });
  sourceIds.push(sourceId);
  const binding = {
    version: 1,
    bindingId: "metrics-fixture",
    revision: 1,
    editionYear: 2027,
    origin: new URL(url).origin,
    entryPath: "/",
    documentPaths: ["/"],
  };
  const recipe = linkedLineupProgram(slug, {
    scope: "main",
    heading: "h1",
    date: ".dates",
    continuation: ".more",
  });
  const body = `<head><link rel="canonical" href="${url}"></head><body>
    <p class="dates">7 - 10 July 2027</p><main><h1>Line-up 2027</h1>
    <a href="/acts/fixture">Fixture Act</a><p class="more">${continuationText}</p></main></body>`;
  const scope = { sourceId, editionId, actorId: actor.id };
  if (selected) {
    const authority = { artistPathPrefix: "/acts/", continuationText };
    await selectProgram(db, scope, { binding, recipe }, body, authority);
  } else {
    await registerRecipeDraft(databaseOf(db), scope, binding, recipe);
    await db.importerRecipeActivation.create({ data: { sourceId, revision: 1, generation: 1 } });
  }
  /** Only the audit entries differ from the ones that the administrator commands write. */
  const audit = (action: string, hours: number, data: object = {}) =>
    db.adminAuditEntry.create({
      data: {
        action,
        actorId: actor.id,
        actorLabel: "administrator",
        resourceKey: sourceId,
        createdAt: ago(hours),
        ...data,
      },
    });
  /** One scheduled check by the real worker with a mocked page. */
  const run = async (request: Page) => {
    await db.festivalSource.update({ where: { id: sourceId }, data: { nextRunAt: new Date() } });
    const claim = await claimRecipeSourceLease(databaseOf(db), {
      sourceId,
      editionId,
      owner: randomUUID(),
      ttlMs: 120_000,
    });
    assert(claim);
    const input = { trigger: "SCHEDULE" as const, sourceCommit: "1".repeat(40) };
    const result = await executeDueRecipe(databaseOf(db), claim, input, () => request);
    const cost = await db.recipeAttemptCost.findUnique({
      where: { attemptPinId: claim.pin.attemptId },
      select: { outcome: true, reason: true, requests: true, responseBytes: true },
    });
    return { status: result.status, cost };
  };
  const read = async () => {
    const report = await readSourceMetrics(databaseOf(db), { from: ago(24 * 90), to: new Date() });
    const own = <Row extends { sourceId: string }>(rows: Row[]) =>
      rows.filter((row) => row.sourceId === sourceId);
    return {
      report,
      rows: own(report.window.revisions),
      items: own(report.maintenanceItems),
    };
  };
  return { slug, url, body, actor, sourceId, editionId, audit, run, read };
}

test("a live run records its cost, and a shadow run or an expired row leaves nothing", async () => {
  const { slug, url, body, actor, sourceId, editionId, audit, run, read } = await fixture({
    selected: true,
  });
  const page = async () => new Response(body, { headers: { "content-type": "text/html" } });
  await audit(sourceRegisterAction, 5, { metadata: { reason: "Private words of the operator" } });
  await audit(recipeSelectionAction, 4, {
    beforeValue: { revision: null },
    afterValue: { revision: 1 },
    metadata: { reason: "Private words of the operator" },
  });
  await audit(recipeSourceAuthorityAction, 4, {
    afterValue: { fields: [] },
    metadata: { revision: 1 },
  });
  const expired = randomUUID();
  const old = new Date(now.getTime() - METRICS_RETENTION_MS - hour);
  await db.recipeAttemptPin.create({
    data: { id: expired, sourceId, revision: 1, generation: 1, claimedAt: old },
  });
  await db.recipeAttemptCost.create({
    data: {
      attemptPinId: expired,
      finishedAt: old,
      outcome: "unchanged",
      requests: 1,
      responseBytes: 1,
    },
  });

  assert.deepEqual(await run(async () => new Response("Unavailable", { status: 500 })), {
    status: "failed",
    cost: { outcome: "failed", reason: "http", requests: 1, responseBytes: 0 },
  });
  const responseBytes = Buffer.byteLength(body);
  assert.deepEqual(await run(page), {
    status: "reviewPending",
    cost: { outcome: "reviewPending", reason: null, requests: 1, responseBytes },
  });
  const { id: candidateId } = await db.ingestionCandidate.update({
    where: {
      id: (await db.ingestionCandidate.findFirstOrThrow({ where: { festivalSlug: slug } })).id,
    },
    data: { reviewState: "APPROVED", reviewedAt: new Date() },
  });
  await audit(lineupApprovalAction, 0, { resourceKey: null, target: candidateId });
  const expiredCost = await db.recipeAttemptCost.count({ where: { attemptPinId: expired } });
  assert.equal(expiredCost, 0);

  const before = await read();
  const draft = await databaseOf(db).transaction((tx) =>
    loadApplicableStoredRecipeDraft(tx, { sourceId, revision: 1 }),
  );
  const source = await db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  const registration = await db.adminAuditEntry.findFirstOrThrow({
    where: { action: "importer.recipe.draft.registered", resourceKey: sourceId },
  });
  const { sourceSha256, pairSha256 } = recipeSourceAuthorityKey(source, 1, draft);
  const { programSha256 } = draft;
  const shadow = await inspectProgramShadow(
    databaseOf(db),
    actor.id,
    {
      sourceId,
      editionId,
      revision: 1,
      registrationAuditId: registration.id,
      sourceSha256,
      pairSha256,
      programSha256,
      selection: { generation: 1, revision: 1 },
    },
    () => page,
  );
  assert.equal(shadow.status, "captured");
  const after = await read();
  assert.deepEqual(after.rows, before.rows);
  const [row, other] = after.rows;
  assert.equal(other, undefined);
  assert.deepEqual(row.outcomes, { failed: 1, reviewPending: 1 });
  assert.deepEqual(row.cost, { runs: 2, recorded: 2, requests: 2, responseBytes });
  assert.deepEqual(row.retries, { runs: 1, recorded: 1, requests: 1, responseBytes });
  assert.equal(row.pattern, "singlePage");
  const [item] = after.items;
  assert.deepEqual([item.kind, item.completedBy, item.revision], ["onboarding", "recipe", 1]);
  assert.equal(item.elapsedHours, 5);

  const text = JSON.stringify(after.report);
  assert(text.includes(slug));
  for (const secret of [new URL(url).host, actor.id, actor.email, "Private words", "Fixture Act"])
    assert(!text.includes(secret), secret);

  // Runs from before the cost records keep what their audit entry or attempt proves.
  await db.recipeAttemptCost.deleteMany({ where: { pin: { sourceId } } });
  const [baseline] = (await read()).rows;
  assert.deepEqual(baseline.outcomes, { failed: 1, reviewPending: 1 });
  assert.equal(baseline.durationMs.count, 2);
  assert.deepEqual(baseline.cost, { runs: 2, recorded: 0, requests: null, responseBytes: null });
});

test("a run that exceeds a limit records its cause", async () => {
  const { run, read } = await fixture({ selected: true });
  const tooLarge = Buffer.alloc(PROGRAM_PAGE_BYTES + 1, "x");
  const { status, cost } = await run(
    async () => new Response(tooLarge, { headers: { "content-type": "text/html" } }),
  );
  assert.equal(status, "failed");
  assert.deepEqual(cost, {
    outcome: "failed",
    reason: "bodyTooLarge",
    requests: 1,
    responseBytes: tooLarge.length,
  });
  const [row] = (await read()).rows;
  assert.deepEqual(row.reasons, { bodyTooLarge: 1 });
  assert.equal(row.limitReached, 1);
});

test("field ages follow accepted evidence of live runs and agree with the public check", async () => {
  const { slug, url, actor, sourceId, editionId, audit, read } = await fixture();
  const fields = ["lineup", "ticketStatus"];
  await audit(recipeSourceAuthorityAction, 72, {
    afterValue: { fields },
    metadata: { revision: 1 },
  });
  /** One stored result. Only the claim of the worker makes it a live run. */
  const store = async (
    hours: number,
    shape: { live?: boolean; review?: string; error?: string; evidence?: string[] },
  ) => {
    const { live = true, review, error, evidence = fields } = shape;
    const endedAt = ago(hours);
    const key = { sourceId, revision: 1 };
    const pinId = live ? randomUUID() : null;
    if (pinId)
      await db.recipeAttemptPin.create({
        data: { ...key, id: pinId, generation: 1, claimedAt: endedAt },
      });
    const { id: recipeCaptureId } = await db.importerRecipeCaptureRun.create({
      data: {
        ...key,
        pinId,
        recordedBy: live ? RECIPE_WORKER_LABEL : actor.id,
        recordedAt: endedAt,
        expiresAt: ago(hours - 168),
        manifest: {},
        manifestSha256: "0".repeat(64),
      },
    });
    const run = await db.ingestionRun.create({
      data: { schemaVersion: 1, trigger: "MANUAL", sourceCommit: "1".repeat(40), totalSources: 1 },
    });
    const { candidate } = await db.ingestionAttempt.create({
      data: {
        runId: run.id,
        recipeCaptureId,
        festivalSlug: slug,
        requestedUrl: url,
        httpStatus: 200,
        durationMs: 0,
        parserVersions: {},
        status: review ? "REVIEW" : "UNCHANGED",
        error,
        startedAt: endedAt,
        endedAt,
        candidate: {
          create: {
            runId: run.id,
            festivalSlug: slug,
            schemaVersion: 1,
            sourceYear: 2027,
            normalized: { observedEditionYears: [2027] },
            warnings: [],
            publishable: false,
            ...(review && { reviewState: review as "PUBLISHED", reviewedAt: endedAt }),
            evidence: {
              create: evidence.map((field) => ({
                field,
                sourceUrl: url,
                contentHash: "0".repeat(64),
                observedAt: endedAt,
                adapter: "fixture",
              })),
            },
          },
        },
      },
      select: { candidate: { select: { id: true } } },
    });
    return candidate!.id;
  };
  /** Hours since each field group of this source was verified. */
  const ages = async () => {
    const { fieldGroups } = (await read()).report.current;
    const age = (name: string) => {
      const verifiedAt = fieldGroups.find(({ group }) => group === name)!.lastVerified[sourceId];
      return verifiedAt && (now.getTime() - verifiedAt.getTime()) / hour;
    };
    return { lineup: age("lineup"), ticketStatus: age("ticketStatus") };
  };

  assert.deepEqual(await ages(), { lineup: null, ticketStatus: null });
  await store(48, {});
  assert.deepEqual(await ages(), { lineup: 48, ticketStatus: 48 });
  assert.deepEqual(await sourceCheckedAt(db, editionId), ago(48));
  await store(20, { review: "PENDING" });
  await store(16, { review: "REJECTED" });
  // The line-up was accepted. The ticket page of the same run failed.
  await store(12, { review: "PUBLISHED", error: "fetch_error", evidence: ["lineup"] });
  assert.deepEqual(await ages(), { lineup: 12, ticketStatus: 48 });
  assert.deepEqual(await sourceCheckedAt(db, editionId), ago(48));
  // A line-up review keeps its proof in the decision and stores no field evidence.
  const candidateId = await store(6, { review: "APPROVED", evidence: [] });
  await audit(lineupApprovalAction, 6, { resourceKey: null, target: candidateId });
  assert.deepEqual(await ages(), { lineup: 6, ticketStatus: 48 });

  const before = await read();
  await store(1, { live: false });
  await store(1, { live: false, review: "PUBLISHED" });
  assert.deepEqual(await ages(), { lineup: 6, ticketStatus: 48 });
  assert.deepEqual((await read()).rows, before.rows);
  assert.equal(before.rows[0].cost.recorded, 0);
  assert.equal(before.rows[0].cost.requests, null);
});

test("maintenance records are audited, bound to the running release and change no source", async () => {
  const { actor, sourceId, read } = await fixture();
  const source = () => db.festivalSource.findUniqueOrThrow({ where: { id: sourceId } });
  const before = await source();
  const release = "a".repeat(40);
  const record = (value: object, actorId = actor.id, id = sourceId) =>
    recordSourceMaintenance(
      databaseOf(db),
      { operation: "recordMaintenance", sourceId: id, record: value as { event: "closed" } },
      actorId,
      release,
    );
  const started = { event: "started", kind: "repair", reason: "accessBlocked" };
  const { auditId } = await record(started);
  const audit = await db.adminAuditEntry.findUniqueOrThrow({ where: { id: auditId } });
  assert.deepEqual([audit.actorId, audit.resourceKey], [actor.id, sourceId]);
  await assert.rejects(record(started, "no-admin"), RecipeAdministratorRequiredError);
  await assert.rejects(record(started, actor.id, "unknown"), RecipeSelectionConflictError);
  await assert.rejects(record({ ...started, reason: "Free text" }));
  await assert.rejects(
    record({ event: "codeRelease", commit: "b".repeat(40) }),
    RecipeSelectionConflictError,
  );
  await record({ event: "codeRelease", commit: release });
  const { items } = await read();
  assert.deepEqual(
    items.map(({ kind, reason, completedBy, endedAt }) => [kind, reason, completedBy, endedAt]),
    [["repair", "accessBlocked", "codeRelease", null]],
  );
  assert.deepEqual(await source(), before);
});

test("the report window has whole UTC days within the retention", () => {
  const time = new Date("2027-03-10T15:00:00Z");
  const days = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });
  assert.deepEqual(metricsWindow({}, time), days("2026-12-10T15:00:00Z", "2027-03-10T15:00:00Z"));
  assert.deepEqual(
    metricsWindow({ from: "2027-02-01", to: "2027-02-28" }, time),
    days("2027-02-01", "2027-03-01"),
  );
  assert.equal(metricsWindow({ from: "2027-02-02", to: "2027-02-01" }, time), null);
  assert.equal(metricsWindow({ from: "2025-01-01", to: "2025-02-01" }, time), null);
});

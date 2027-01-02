import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { databaseOf } from "../lib/database.ts";
import { createPrismaClient } from "../lib/prisma-client.mjs";
import {
  candidateEvidenceRows,
  createIngestionRun,
  finishIngestionRun,
  MAX_EVIDENCE_EXCERPT,
} from "../lib/ingestion/repository.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";
import { proposedCandidate } from "./support/proposed-candidate.ts";
import { catalogSeed } from "./support/catalog.ts";
import { seedCatalog } from "./support/seed-catalog.ts";
import { stageCandidate } from "./support/staged-candidate.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const festivalSlug = "synthetic-fest";
const url = "https://festival.example.test/";
before(() => seedCatalog(db, catalogSeed));
after(() => db.$disconnect());

test("a candidate is stored with bounded evidence and its exact differences", async () => {
  const fetchedAt = new Date().toISOString();
  const candidate = proposedCandidate({ festivalSlug, url, editionYear: 2027 }, fetchedAt, {
    startDate: "2027-06-02",
    lineup: ["Example Act"],
  });
  candidate.evidence[0].excerpt = "x".repeat(MAX_EVIDENCE_EXCERPT + 1);
  delete candidate.evidence[1].excerpt;
  const change = { field: "startDate", before: "2027-06-01", after: "2027-06-02" };
  const attempt = await stageCandidate(db, {
    schemaVersion: 1,
    festivalSlug,
    sourceUrl: url,
    fetchedAt,
    candidate,
    changes: [{ kind: "date_changed", ...change, reviewRequired: true }],
    publishable: false,
    reviewReasons: ["The date requires review"],
  });
  const stored = await db.ingestionCandidate.findUniqueOrThrow({
    where: { attemptId: attempt.id },
    include: { evidence: { orderBy: { field: "desc" } }, diffs: true },
  });
  assert.deepEqual(stored.normalized, JSON.parse(JSON.stringify(candidate)));
  assert.equal(stored.sourceYear, 2027);
  assert.equal(stored.publishable, false);
  assert.equal(stored.evidence[0].excerpt.length, MAX_EVIDENCE_EXCERPT);
  assert.equal(stored.evidence[1].excerpt, null);
  assert.deepEqual(
    stored.evidence.map(({ field, observedValue, contentHash }) => [
      field,
      observedValue,
      contentHash,
    ]),
    candidateEvidenceRows(candidate).map(({ field, observedValue, contentHash }) => [
      field,
      observedValue,
      contentHash,
    ]),
  );
  assert.deepEqual(
    stored.diffs.map(({ field, beforeValue, afterValue, reviewRequired }) => ({
      field,
      beforeValue,
      afterValue,
      reviewRequired,
    })),
    [
      {
        field: change.field,
        beforeValue: change.before,
        afterValue: change.after,
        reviewRequired: true,
      },
    ],
  );
});

test("a finished run counts partial and failed attempts truthfully", async () => {
  const cases = [
    [["UNCHANGED"], ["COMPLETED", 1, 0, 0]],
    [["FAILED"], ["FAILED", 0, 1, 0]],
    [
      ["PUBLISHABLE", "FAILED"],
      ["PARTIAL", 1, 1, 0],
    ],
    [
      ["REVIEW", "partial"],
      ["PARTIAL", 1, 1, 2],
    ],
  ];
  for (const [statuses, expected] of cases) {
    const run = await createIngestionRun(databaseOf(db), {
      trigger: "TEST",
      sourceCommit: "test",
      totalSources: statuses.length,
    });
    const now = new Date();
    await db.ingestionAttempt.createMany({
      data: statuses.map((status) => ({
        runId: run.id,
        festivalSlug,
        requestedUrl: url,
        startedAt: now,
        endedAt: now,
        durationMs: 0,
        parserVersions: {},
        // A checked page with one failed follow-up keeps its candidate and its error.
        ...(status === "partial" ? { status: "REVIEW", error: "Follow-up failed" } : { status }),
      })),
    });
    const { status, successful, failed, reviewRequired } = await finishIngestionRun(
      databaseOf(db),
      run.id,
    );
    assert.deepEqual([status, successful, failed, reviewRequired], expected);
  }
});

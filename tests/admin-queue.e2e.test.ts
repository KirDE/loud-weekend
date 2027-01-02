import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { AdminChangeStatus, FestivalSubmissionStatus } from "@prisma/client";
import type { AdminChangeView } from "../lib/admin-queue.ts";
import * as store from "../lib/admin-store.ts";
import { db } from "./support/db.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const prefix = `queue-${randomUUID()}`;
const older = new Date("2020-01-01T00:00:00Z");
const newer = (index: number) => new Date(Date.UTC(2090, 0, 1) + index * 60_000);
const many = <Row>(count: number, row: (index: number) => Row) =>
  Array.from({ length: count }, (_, index) => row(index));

const change = (id: string, status: AdminChangeStatus, createdAt: Date) => ({
  id: `${prefix}-${id}`,
  resourceKind: "ARTIST" as const,
  resourceKey: prefix,
  field: "biography",
  baseRevision: 0,
  beforeValue: "Stored text",
  afterValue: "Reviewed text",
  sourceEvidence: {},
  confidence: 100,
  status,
  createdAt,
});
const submission = (id: string, status: FestivalSubmissionStatus, submittedAt: Date) => ({
  publicReference: `${prefix}-${id}`,
  fingerprint: `${prefix}-${id}`,
  name: "Queue Festival",
  editionYear: 2027,
  officialUrl: "https://queue.example.test/",
  submitterHash: prefix,
  status,
  submittedAt,
});

test.after(async () => {
  await db.adminChange.deleteMany({ where: { resourceKey: prefix } });
  await db.adminResourceState.deleteMany({ where: { resourceKey: { startsWith: prefix } } });
  await db.festivalSubmission.deleteMany({ where: { submitterHash: prefix } });
  await db.$disconnect();
});

test("the snapshot keeps waiting rows that are older than 100 decided ones", async () => {
  await db.adminChange.createMany({
    data: [
      change("waiting", "PENDING", older),
      ...many(100, (index) => change(`rejected-${index}`, "REJECTED", newer(index))),
    ],
  });
  await db.festivalSubmission.createMany({
    data: [
      submission("waiting", "PENDING", older),
      ...many(100, (index) => submission(`approved-${index}`, "APPROVED", newer(index))),
    ],
  });
  const { changes, submissions, queues } = await store.adminSnapshot();
  assert.ok(changes.some(({ id }) => id === `${prefix}-waiting`));
  assert.ok(changes.some(({ id }) => id === `${prefix}-rejected-99`));
  assert.ok(submissions.some((item) => item.publicReference === `${prefix}-waiting`));
  const where = { status: "PENDING" as const };
  assert.equal(queues.changes.pending, await db.adminChange.count({ where }));
  assert.equal(queues.submissions.pending, await db.festivalSubmission.count({ where }));
});

test("the pages of each change view list every matching row once", async () => {
  await db.adminChange.createMany({
    data: [
      ...many(150, (index) => change(`pending-${index}`, "PENDING", newer(index % 3))),
      change("conflict", "CONFLICT", older),
    ],
  });
  const listed = async (view: AdminChangeView) => {
    const ids: string[] = [];
    for (;;) {
      const { changes, queues } = await store.adminSnapshot({
        view,
        changes: ids.length,
        submissions: 0,
      });
      ids.push(...changes.map(({ id }) => id));
      if (ids.length >= queues.changes.total) return ids.sort();
    }
  };
  const stored = async (status: AdminChangeStatus | { not: AdminChangeStatus }) =>
    (await db.adminChange.findMany({ where: { status }, select: { id: true } }))
      .map(({ id }) => id)
      .sort();
  assert.deepEqual(await listed("pending"), await stored("PENDING"));
  assert.deepEqual(await listed("conflicts"), await stored("CONFLICT"));
  assert.deepEqual(await listed("reviewed"), await stored({ not: "PENDING" }));
});

test("a revision is read for the requested resource only", async () => {
  await db.adminResourceState.createMany({
    data: [
      { resourceKind: "FESTIVAL", resourceKey: prefix, revision: 3, values: {}, updatedAt: older },
      ...many(100, (index) => ({
        resourceKind: "ARTIST" as const,
        resourceKey: `${prefix}-${index}`,
        revision: 1,
        values: {},
        updatedAt: newer(index),
      })),
    ],
  });
  assert.equal(await store.resourceRevision("festival", prefix), 3);
  assert.equal(await store.resourceRevision("artist", prefix), 0);
  assert.equal(await store.resourceRevision("unknown", prefix), null);
  assert.equal(await store.resourceRevision("festival", ""), null);
});

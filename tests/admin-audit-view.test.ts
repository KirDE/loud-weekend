import assert from "node:assert/strict";
import test from "node:test";
import { auditEntryView } from "../lib/admin.ts";

const stored = {
  id: "entry",
  createdAt: new Date("2030-01-02T03:04:05.000Z"),
  actorId: "actor",
  actorLabel: "actor@example.test",
  action: "fixture.action",
  resourceKind: null,
  resourceKey: null,
  beforeValue: null,
  afterValue: null,
  evidence: null,
  metadata: null,
  target: null,
  detail: null,
};

function shown(values: Partial<Parameters<typeof auditEntryView>[0]>) {
  const { target, detail } = auditEntryView({ ...stored, ...values });
  return [target, detail];
}

test("an entry of the operator script shows its request", () => {
  const detail = { method: "POST", pathname: "/api/admin/", status: 201 };
  assert.deepEqual(shown({ detail }), ["system", JSON.stringify(detail)]);
});

test("target and detail stand in for a missing resource key and missing metadata", () => {
  const legacy = { target: "fixture-change", detail: { decision: "approved" } };
  assert.deepEqual(shown(legacy), ["fixture-change", '{"decision":"approved"}']);
  assert.deepEqual(shown({ ...legacy, resourceKey: "fixture-festival", metadata: { draft: 1 } }), [
    "fixture-festival",
    '{"draft":1}',
  ]);
  assert.deepEqual(shown({}), ["system", "{}"]);
});

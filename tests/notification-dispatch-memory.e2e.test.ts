import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { db } from "../lib/db.ts";
import { dispatchDue } from "../lib/notifications.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const fixture = `dispatch-memory-${randomUUID()}`;
const email = `${fixture}@example.test`;
let userId: string;

/** One change at each of this many festivals, so that each alert is a message of its own. */
async function queue(count: number) {
  const keys = Array.from({ length: count }, (_, index) => `user-test:${userId}:${index}`);
  await db.notificationEvent.createMany({
    data: keys.map((key) => ({
      id: key,
      dedupeKey: key,
      festivalId: `${fixture}-${key}`,
      type: "TIMETABLE_PUBLISHED",
      title: "Fixture",
      message: "Synthetic only",
      occurredAt: new Date(),
    })),
  });
  await db.notificationDelivery.createMany({
    data: keys.map((eventId) => ({
      eventId,
      userId,
      channel: "WEB_PUSH",
      frequency: "IMMEDIATE",
      nextAttemptAt: new Date(0),
    })),
  });
}
const deliveries = () => db.notificationDelivery.findMany({ where: { userId } });

test.beforeEach(async () => {
  // Alerts that an earlier suite left due would join these runs.
  await db.notificationDelivery.deleteMany();
  userId = (await db.user.create({ data: { email } })).id;
});

test.afterEach(async () => {
  await db.user.deleteMany({ where: { email } });
  await db.notificationEvent.deleteMany({ where: { festivalId: { startsWith: fixture } } });
});

test.after(() => db.$disconnect());

test("a full batch for one user with many stored subscriptions fits into a small heap", async () => {
  await db.notificationSubscription.createMany({
    data: Array.from({ length: 200 }, (_, index) => ({
      userId,
      channel: "WEB_PUSH",
      endpoint: `https://push.example.test/${index}`,
      metadata: { fixture: "x".repeat(4000) },
    })),
  });
  await queue(500);
  const script = `
    const { dispatchDue } = await import("./lib/notifications.ts");
    const { db } = await import("./lib/db.ts");
    console.log("processed", (await dispatchDue(undefined, 500)).length);
    await db.$disconnect();
  `;
  const run = spawnSync(
    process.execPath,
    ["--max-old-space-size=160", "--import", "tsx", "--input-type=module", "-e", script],
    { encoding: "utf8", env: { ...process.env, WEB_PUSH_WEBHOOK_URL: "" } },
  );
  assert.equal(run.status, 0, run.stderr.slice(0, 2000));
  assert.match(run.stdout, /processed 500/);
  // Without a provider every message counts its attempt instead of staying claimed.
  const states = new Set((await deliveries()).map((item) => `${item.status} ${item.attempts}`));
  assert.deepEqual([...states], ["PENDING 1"]);
});

test("a message goes to the newest enabled subscription of its own channel", async () => {
  const enrolled = [
    { channel: "WEB_PUSH", endpoint: "old browser", enabled: true },
    { channel: "WEB_PUSH", endpoint: "new browser", enabled: true },
    { channel: "WEB_PUSH", endpoint: "disabled browser", enabled: false },
    { channel: "TELEGRAM", endpoint: "chat", enabled: true },
  ] as const;
  for (const [index, item] of enrolled.entries())
    await db.notificationSubscription.create({
      data: { ...item, userId, updatedAt: new Date(Date.UTC(2027, 0, index + 1)) },
    });
  await queue(1);
  const originalFetch = globalThis.fetch;
  const endpoints: string[] = [];
  process.env.WEB_PUSH_WEBHOOK_URL = "https://provider.example.test/push";
  globalThis.fetch = async (_input, init) => {
    endpoints.push(JSON.parse(String(init?.body)).endpoint);
    return new Response("fixture receiver", { status: 202 });
  };
  try {
    await dispatchDue();
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.WEB_PUSH_WEBHOOK_URL;
  }
  assert.deepEqual(endpoints, ["new browser"]);
  assert.equal((await deliveries())[0].status, "SENT");
});

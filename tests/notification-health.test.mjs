import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("scheduler liveness is degraded until a delivery provider is configured", async () => {
  const directory = await mkdtemp(join(tmpdir(), "festival-notification-health-"));
  const stateFile = join(directory, "state.json");
  const finishedAt = new Date().toISOString();
  await writeFile(
    stateFile,
    JSON.stringify({
      finishedAt,
      ok: true,
      processed: 0,
      statuses: {},
      lastDeliveryAt: finishedAt,
      lastDeliveryStatuses: { sent: 1 },
    }),
  );
  process.env.NOTIFICATION_SCHEDULER_STATE_FILE = stateFile;
  delete process.env.EMAIL_WEBHOOK_URL;
  delete process.env.TELEGRAM_BOT_TOKEN;
  delete process.env.WEB_PUSH_WEBHOOK_URL;
  delete process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_KEY;
  const { GET } = await import("../app/api/health/notification-scheduler/route.ts");

  const degraded = await GET();
  assert.equal(degraded.status, 503);
  const degradedBody = await degraded.json();
  assert.equal(degradedBody.status, "degraded");
  assert.equal(degradedBody.schedulerStatus, "ok");
  assert.equal(degradedBody.deliveryReady, false);
  assert.deepEqual(degradedBody.providers, { EMAIL: false, TELEGRAM: false, WEB_PUSH: false });
  assert.deepEqual(degradedBody.lastDeliveryStatuses, { sent: 1 });
  assert.ok(degradedBody.ageSeconds >= 0 && degradedBody.ageSeconds <= 2);

  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  const healthy = await GET();
  assert.equal(healthy.status, 200);
  const body = await healthy.json();
  assert.equal(body.status, "ok");
  assert.equal(body.schedulerStatus, "ok");
  assert.equal(body.deliveryReady, true);
  assert.deepEqual(body.providers, { EMAIL: true, TELEGRAM: false, WEB_PUSH: false });
  assert.deepEqual(body.lastDeliveryStatuses, { sent: 1 });
  await rm(directory, { recursive: true, force: true });
});

test("health is degraded while the last deliveries failed or their provider URL is unusable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "festival-notification-health-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateFile = join(directory, "state.json");
  process.env.NOTIFICATION_SCHEDULER_STATE_FILE = stateFile;
  process.env.EMAIL_WEBHOOK_URL = "https://provider.example.test/email";
  const { GET } = await import("../app/api/health/notification-scheduler/route.ts");
  for (const [lastDeliveryStatuses, httpStatus, status] of [
    [undefined, 200, "ok"],
    [{ skipped: 2 }, 200, "ok"],
    [{ retry: 2 }, 503, "degraded"],
    [{ failed: 1, skipped: 1 }, 503, "degraded"],
    [{ sent: 1, retry: 2, failed: 1 }, 200, "ok"],
  ]) {
    const finishedAt = new Date().toISOString();
    await writeFile(stateFile, JSON.stringify({ finishedAt, ok: true, lastDeliveryStatuses }));
    const response = await GET();
    assert.equal(response.status, httpStatus, JSON.stringify(lastDeliveryStatuses));
    const body = await response.json();
    assert.equal(body.status, status);
    assert.equal(body.schedulerStatus, "ok");
  }
  for (const url of [
    "https://relay:hidden-value@provider.example.test/email",
    "provider.example.test/email?key=hidden-value",
    "localhost:3000/email",
  ]) {
    process.env.EMAIL_WEBHOOK_URL = url;
    const response = await GET();
    assert.equal(response.status, 503, url);
    const text = await response.text();
    assert.equal(JSON.parse(text).providers.EMAIL, false);
    assert.doesNotMatch(text, /hidden-value/);
  }
});

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { readBoundedJson, readSmallJson } from "../lib/bounded-json.ts";

const post = (body) =>
  new Request("https://example.test/", { method: "POST", body, duplex: "half" });

test("a body up to the limit is parsed, also across split characters", async () => {
  const bytes = new TextEncoder().encode('{"name":"Фест"}');
  const split = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.deepEqual(await readBoundedJson(post(split), bytes.length), { value: { name: "Фест" } });
  assert.deepEqual(await readBoundedJson(post(bytes), bytes.length - 1), { tooLarge: true });
});

test("a refused body is read to its end, so its connection can serve the next request", async () => {
  for (const [byte, result] of [
    [0x20, { tooLarge: true }],
    [0xff, {}],
  ]) {
    let sent = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (sent === 64) return controller.close();
        sent += 1;
        controller.enqueue(new Uint8Array(1024).fill(byte));
      },
    });
    assert.deepEqual(await readBoundedJson(post(body), 4096), result);
    assert.equal(sent, 64);
  }
});

test("a connection that breaks during a refused body does not hang or throw", async () => {
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      sent += 1;
      if (sent > 8) controller.error(new Error("aborted"));
      else controller.enqueue(new Uint8Array(1024).fill(0x20));
    },
  });
  assert.deepEqual(await readBoundedJson(post(body), 4096), { tooLarge: true });
});

test("missing, malformed and wrongly encoded bodies have no value", async () => {
  for (const body of [undefined, "", '{"open":', Uint8Array.of(0x22, 0xff, 0x22)])
    assert.deepEqual(await readBoundedJson(post(body), 4096), {});
});

test("the routes open to visitors refuse a body above 32 KB", async () => {
  const text = (length) => JSON.stringify("x".repeat(length));
  assert.equal((await readSmallJson(post(text(30_000)))).length, 30_000);
  assert.equal(await readSmallJson(post(text(33_000))), undefined);
});

test("only operator and internal routes read a request body without a limit", async () => {
  const unlimited = [];
  for (const file of await readdir("app/api", { recursive: true })) {
    const path = file.replaceAll("\\", "/");
    if (!path.endsWith("route.ts") || path.startsWith("admin/")) continue;
    if (
      /request\.(?:json|text|formData|arrayBuffer|blob)\(/.test(
        await readFile(`app/api/${path}`, "utf8"),
      )
    )
      unlimited.push(path);
  }
  // Both require INTERNAL_API_SECRET before they read anything.
  assert.deepEqual(unlimited.sort(), [
    "notifications/dispatch/route.ts",
    "notifications/events/route.ts",
  ]);
});

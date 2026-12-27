// test-suite: notifications:e2e
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { db } from "../lib/db.ts";
import { dispatchDue } from "../lib/notifications.ts";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "../lib/session-token.ts";
import { requireLocalDisposableDatabase } from "./support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const origin = "https://app.example.test";
const api = `${origin}/api/notifications`;
const configuration = {
  TELEGRAM_BOT_TOKEN: "synthetic-token",
  TELEGRAM_BOT_NAME: "FixtureAlertsBot",
  TELEGRAM_WEBHOOK_SECRET: "synthetic-webhook-secret",
};
const email = `telegram-${randomUUID()}@example.test`;
const festivalId = `telegram-fixture-${randomUUID()}:2027`;
let userId: string;

// The real route handlers run; only the request cookies are replaced.
const cookies = new Map<string, { value: string }>();
Object.assign(globalThis, { testCookies: cookies });
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "next/headers") return nextResolve(specifier, context);
    const source = "export const cookies = async () => globalThis.testCookies";
    return { url: `data:text/javascript,${source}`, shortCircuit: true };
  },
});

/** The simulated Telegram server keeps every message that a chat receives. */
const received: { chat_id: number | string; text: string }[] = [];
let beforeAcceptance: (() => Promise<unknown>) | undefined;
const telegram = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const known = request.url === `/bot${configuration.TELEGRAM_BOT_TOKEN}/sendMessage`;
  if (known) received.push(JSON.parse(body));
  await beforeAcceptance?.();
  response.writeHead(known ? 200 : 404).end("{}");
});

/** Sends one message to the bot the way Telegram does, and returns the bot's answer. */
async function say(
  text: string | undefined,
  { chat = 501, type = "private", language = "en", secret = "synthetic-webhook-secret" } = {},
) {
  const { POST } = await import("../app/api/notifications/telegram/webhook/route.ts");
  const message = {
    message_id: 1,
    date: 1,
    text,
    chat: { id: chat, type },
    from: { id: 1, is_bot: false, first_name: "Fixture", language_code: language },
  };
  const response = await POST(
    new Request(`${api}/telegram/webhook/`, {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ update_id: 1, message }),
    }),
  );
  const answer = await response.json();
  if (response.status === 200 && answer.method) {
    assert.equal(answer.method, "sendMessage");
    assert.equal(answer.chat_id, chat);
  }
  return { status: response.status, text: answer.text as string | undefined };
}

type Handler = (request: Request) => Promise<Response>;
const browser = (handler: Handler, method: string, body: unknown) =>
  handler(
    new Request(`${api}/`, { method, headers: { origin }, body: JSON.stringify(body ?? {}) }),
  );
async function requestLink() {
  const { POST } = await import("../app/api/notifications/telegram/route.ts");
  return browser(POST, "POST", {});
}
async function newCode() {
  const link = new URL((await (await requestLink()).json()).url);
  assert.equal(link.origin + link.pathname, "https://t.me/FixtureAlertsBot");
  return link.searchParams.get("start")!;
}
const chats = async () =>
  (await db.notificationSubscription.findMany({ where: { userId, channel: "TELEGRAM" } })).map(
    (item) => item.endpoint,
  );
const status = async () => {
  const { GET } = await import("../app/api/notifications/status/route.ts");
  return (await GET()).json();
};
const requestTest = async () => {
  const { POST } = await import("../app/api/notifications/status/route.ts");
  return (await browser(POST, "POST", { channel: "TELEGRAM" })).status;
};
/** Queues alerts of this many festivals for this account and returns the results of one dispatcher run. */
async function alert(count = 1) {
  received.length = 0;
  for (let index = 0; index < count; index++)
    await db.notificationEvent.create({
      data: {
        dedupeKey: randomUUID(),
        festivalId: `${index}-${festivalId}`,
        type: "TICKETS_ON_SALE",
        title: "Fixture festival",
        message: "Tickets are on sale",
        occurredAt: new Date(),
        deliveries: {
          create: {
            userId,
            channel: "TELEGRAM",
            frequency: "IMMEDIATE",
            nextAttemptAt: new Date(0),
          },
        },
      },
    });
  return (await dispatchDue()).map((result) => result.status);
}

test.before(async () => {
  await new Promise<void>((resolve) => telegram.listen(0, "127.0.0.1", resolve));
  const { port } = telegram.address() as AddressInfo;
  const request = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.telegram.org");
    return request(`http://127.0.0.1:${port}${url.pathname}`, init);
  };
  // Alerts that earlier suites left behind would join these runs.
  await db.notificationDelivery.deleteMany();
  const token = newSessionToken();
  const user = await db.user.create({
    data: {
      email,
      sessions: {
        create: {
          tokenHash: sessionTokenHash(token),
          expiresAt: new Date(Date.now() + 600_000),
        },
      },
      notificationPreferences: {
        create: { eventType: "TICKETS_ON_SALE", channel: "TELEGRAM", activatedAt: new Date(0) },
      },
    },
  });
  userId = user.id;
  cookies.set(SESSION_COOKIE, { value: token });
});

test.beforeEach(async () => {
  Object.assign(process.env, { APP_URL: origin, ...configuration });
  beforeAcceptance = undefined;
  await db.notificationSubscription.deleteMany({ where: { userId } });
  await db.notificationDelivery.deleteMany({ where: { userId } });
});

test.after(async () => {
  await db.user.deleteMany({ where: { email } });
  await db.notificationEvent.deleteMany({ where: { festivalId: { endsWith: festivalId } } });
  await db.$disconnect();
  telegram.close();
});

test("a chat ID from the browser is refused and an entry without confirmation is not used", async () => {
  const { PUT } = await import("../app/api/notifications/subscriptions/route.ts");
  const answer = await browser(PUT, "PUT", { channel: "TELEGRAM", endpoint: "501" });
  assert.equal(answer.status, 400);
  assert.deepEqual(await chats(), []);

  await db.notificationSubscription.create({
    data: { userId, channel: "TELEGRAM", endpoint: "501", metadata: { enrolledBy: "settings" } },
  });
  assert.deepEqual(await alert(), ["skipped"]);
  assert.deepEqual(received, []);
  assert.equal(await requestTest(), 409);
  assert.equal((await status()).subscriptions[0].enabled, false);
});

test("a chat is connected only by the current code, once and before it expires", async () => {
  const replaced = await newCode();
  const code = await newCode();
  const stored = await db.telegramConnectCode.findUniqueOrThrow({ where: { userId } });
  assert.ok(!JSON.stringify(stored).includes(code));
  const lifetime = stored.expiresAt.getTime() - Date.now();
  assert.ok(lifetime > 9 * 60_000 && lifetime <= 10 * 60_000, `${lifetime} ms`);

  const refusal = /expired or was already used.* https:\/\/app\.example\.test\/notifications\/$/;
  assert.match((await say(`/start ${replaced}`)).text!, refusal);
  assert.deepEqual(await chats(), []);
  assert.equal((await status()).telegramLinkUnused, true);

  const answers = await Promise.all([say(`/start ${code}`), say(`/start ${code}`, { chat: 502 })]);
  const connected = answers.filter(({ text }) => text!.startsWith("This chat is connected."));
  assert.equal(connected.length, 1);
  assert.equal((await status()).telegramLinkUnused, false);
  assert.match((await say(`/start ${code}`, { chat: 503 })).text!, refusal);
  const [chat] = await chats();
  assert.equal(chat, answers[0] === connected[0] ? "501" : "502");
  assert.deepEqual(await alert(), ["sent"]);
  assert.equal(received[0].chat_id, chat);
  assert.equal(await requestTest(), 202);

  const expired = await newCode();
  await db.telegramConnectCode.update({
    where: { userId },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });
  assert.match((await say(`/start ${expired}`, { chat: 504 })).text!, refusal);
  assert.deepEqual(await chats(), [chat]);

  // Another chat takes the place of the former one.
  await say(`/start ${await newCode()}`, { chat: 505 });
  assert.deepEqual(await chats(), ["505"]);
});

test("a message without the agreed secret or from a group connects nothing", async () => {
  const code = await newCode();
  for (const secret of ["", "synthetic-webhook-secreT", "synthetic"])
    assert.equal((await say(`/start ${code}`, { secret })).status, 401);
  for (const type of ["group", "supergroup", "channel"])
    assert.deepEqual(await say(`/start ${code}`, { chat: -100501, type }), {
      status: 200,
      text: undefined,
    });
  assert.deepEqual(await chats(), []);
  assert.match((await say(`/start ${code}`)).text!, /^This chat is connected\./);
});

test("/stop in the chat and Delete in the settings both end the alerts", async () => {
  await say(`/start ${await newCode()}`);
  await say("/stop", { chat: 502 });
  assert.deepEqual(await alert(), ["sent"]);
  assert.match((await say("/stop")).text!, /no longer connected/);
  assert.deepEqual(await alert(), ["skipped"]);

  await say(`/start ${await newCode()}`);
  const { DELETE } = await import("../app/api/notifications/subscriptions/route.ts");
  const { id } = await db.notificationSubscription.findFirstOrThrow({ where: { userId } });
  assert.equal((await browser(DELETE, "DELETE", { id })).status, 200);
  assert.deepEqual(await alert(), ["skipped"]);
  assert.deepEqual(received, []);

  // A stop between two messages of one run also holds back the second one.
  await say(`/start ${await newCode()}`);
  beforeAcceptance = () => say("/stop");
  const results = [...(await alert(2)), ...(await dispatchDue()).map(({ status }) => status)];
  assert.deepEqual(results, ["sent", "skipped"]);
  assert.equal(received.length, 1);
});

test("the bot explains the steps in the language of the Telegram app", async () => {
  for (const [language, connected, help, stopped] of [
    ["en-GB", /is connected/, /To connect this chat/, /no longer connected/],
    ["de", /ist verbunden/, /Um diesen Chat zu verbinden/, /nicht mehr verbunden/],
    ["ru", /Чат подключён/, /Чтобы подключить чат/, /Чат отключён/],
    ["fr", /is connected/, /To connect this chat/, /no longer connected/],
  ] as const) {
    assert.match((await say(`/start ${await newCode()}`, { language })).text!, connected);
    for (const text of ["/start", "stop", undefined]) {
      const answer = (await say(text, { language })).text!;
      assert.match(answer, help);
      assert.match(answer, /\/stop\b.* https:\/\/app\.example\.test\/notifications\/$/);
    }
    assert.match((await say("/stop", { language })).text!, stopped);
  }
});

test("Telegram stays off until the token, the bot name and the webhook secret are set", async () => {
  await say(`/start ${await newCode()}`);
  for (const [name, value] of [
    ["TELEGRAM_BOT_TOKEN", ""],
    ["TELEGRAM_BOT_NAME", ""],
    ["TELEGRAM_BOT_NAME", "@FixtureAlertsBot"],
    ["TELEGRAM_WEBHOOK_SECRET", ""],
  ]) {
    Object.assign(process.env, configuration, { [name]: value });
    assert.equal((await status()).providers.TELEGRAM, false, `${name}=${value}`);
    assert.equal((await requestLink()).status, 503);
    assert.equal((await say("/stop", { secret: process.env.TELEGRAM_WEBHOOK_SECRET })).status, 401);
    assert.deepEqual(await alert(), ["retry"]);
    assert.deepEqual(received, []);
    await db.notificationDelivery.deleteMany({ where: { userId } });
  }
  assert.deepEqual(await chats(), ["501"]);
});

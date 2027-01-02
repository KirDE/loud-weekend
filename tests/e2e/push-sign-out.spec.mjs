import { randomUUID } from "node:crypto";
import { expect as defaultExpect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);

// The development server compiles every route on its first request.
const expect = defaultExpect.configure({ timeout: 20_000 });
const db = createPrismaClient();
const prefix = "push-sign-out-";
const pushService = "https://fcm.googleapis.com/wp/";
const endpoint = pushService + randomUUID();
const other = pushService + randomUUID();

test.afterAll(async () => {
  await db.user.deleteMany({ where: { email: { startsWith: prefix } } });
  await db.$disconnect();
});

const stored = async (userId) =>
  (await db.notificationSubscription.findMany({ where: { userId } }))
    .map((row) => row.endpoint)
    .sort();
const subscribed = (page) => page.evaluate(() => localStorage.getItem("subscribed"));
const answerOfPushService = (page, answer) =>
  page.evaluate((value) => localStorage.setItem("pushService", value), answer);

/** A test browser has no push service. A real subscription would contact one. */
async function openWithPush(page, path) {
  await page.addInitScript((value) => {
    const answers = (answer) => localStorage.getItem("pushService") === answer;
    const unsubscribe = async () => {
      if (answers("silent")) await new Promise(() => {});
      localStorage.removeItem("subscribed");
      return true;
    };
    PushManager.prototype.getSubscription = async () => {
      if (answers("silent lookup")) await new Promise(() => {});
      if (answers("late lookup")) await new Promise((resolve) => setTimeout(resolve, 4_000));
      if (answers("failed lookup")) throw new DOMException("No push service", "AbortError");
      return localStorage.getItem("subscribed") && { endpoint: value, unsubscribe };
    };
    const close = () => localStorage.removeItem("shownAlerts");
    ServiceWorkerRegistration.prototype.getNotifications = async () => [{ close }];
  }, endpoint);
  await page.goto(path);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    localStorage.setItem("subscribed", "yes");
    localStorage.setItem("shownAlerts", "1");
  });
}

/** Registers a user with push in this browser and in another one. */
async function register(page, baseURL) {
  const email = `${prefix}${randomUUID()}@example.test`;
  const data = { email, password: "synthetic push test password" };
  const registration = { headers: { origin: baseURL }, data };
  expect((await page.request.post("/api/auth/register/", registration)).status()).toBe(201);
  const { id } = await db.user.findUniqueOrThrow({ where: { email } });
  await db.notificationSubscription.createMany({
    data: [endpoint, other].map((value) => ({ userId: id, channel: "WEB_PUSH", endpoint: value })),
  });
  // The first compilation of the route may take longer than the menu waits for the session.
  expect((await page.request.get("/api/auth/me/")).status()).toBe(200);
  return { id, email };
}

test("signing out ends push in this browser, also if the push service is silent", async ({
  page,
  baseURL,
}) => {
  test.slow();
  const { id, email } = await register(page, baseURL);
  await openWithPush(page, "/about/");
  await answerOfPushService(page, "silent");
  await page.locator(".accountButton", { hasText: email }).click();
  // The page reloads after the sign-out.
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Sign out", exact: true }).click(),
  ]);
  await expect(page.locator(".accountButton")).toHaveText("Account");
  expect((await page.request.get("/api/auth/me/")).status()).toBe(401);
  expect(await stored(id)).toEqual([other]);
  expect(await page.evaluate(() => localStorage.getItem("shownAlerts"))).toBeNull();
});

test("a silent push lookup holds back no change of the sessions", async ({ page, baseURL }) => {
  test.slow();
  const { id, email } = await register(page, baseURL);
  await openWithPush(page, "/account-data/");
  await answerOfPushService(page, "silent lookup");
  const sessions = () => db.session.count({ where: { userId: id } });
  const actions = {
    "Sign out all other devices": "All other devices are signed out.",
    "Save new password": "Your new password is saved. All other devices are signed out.",
  };
  await page.getByLabel("New password").fill("another synthetic push password");
  for (const [name, done] of Object.entries(actions)) {
    const login = { tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) };
    await db.session.create({ data: { userId: id, ...login } });
    await page.getByRole("button", { name }).click();
    await expect(page.getByText(done, { exact: true })).toBeVisible();
    expect(await sessions()).toBe(1);
    // The server does not know which browser this is, so none keeps push.
    expect(await stored(id)).toEqual([]);
  }

  await page.locator(".accountButton", { hasText: email }).click();
  await Promise.all([
    page.waitForEvent("load"),
    page.getByRole("button", { name: "Sign out", exact: true }).click(),
  ]);
  await expect(page.locator(".accountButton")).toHaveText("Account");
  expect(await sessions()).toBe(0);
});

test("push ends in the other browsers with their sessions, and here with the account", async ({
  page,
  baseURL,
}) => {
  test.slow();
  const { id, email } = await register(page, baseURL);
  await openWithPush(page, "/account-data/");
  await expect(page.locator(".accountButton")).toHaveText(email);
  await page.getByRole("button", { name: "Sign out all other devices" }).click();
  await expect(page.getByText("All other devices are signed out.")).toBeVisible();
  expect(await stored(id)).toEqual([endpoint]);
  expect(await subscribed(page)).toBe("yes");

  await page.getByLabel("I understand that this cannot be undone.").check();
  await page.getByRole("button", { name: "Delete account" }).click();
  await expect.poll(() => subscribed(page)).toBeNull();
  expect(await db.user.count({ where: { id } })).toBe(0);
});

test("a browser with push from an earlier account can stop it in EN/DE/RU", async ({
  page,
  baseURL,
}) => {
  test.slow();
  const locales = [
    ["en", "Stop alerts in this browser", "Alerts are stopped", "did not confirm"],
    ["de", "Benachrichtigungen in diesem Browser beenden", "sind beendet", "nicht bestätigt"],
    ["ru", "Отключить уведомления в этом браузере", "отключены", "не подтвердил"],
  ];
  for (const [index, [language, name, stopped, failed]] of locales.entries()) {
    const width = index ? 320 : 1280;
    await page.setViewportSize({ width, height: 900 });
    await chooseLanguage(page, language);
    await openWithPush(page, "/notifications/");
    await answerOfPushService(page, "late lookup");
    await page.reload();
    const stop = page.getByRole("main").getByRole("button", { name });
    await expect(stop).toBeVisible();
    for (const answer of ["failed lookup", "silent lookup", "silent"]) {
      await answerOfPushService(page, answer);
      await stop.press("Enter");
      await expect(page.getByRole("main").getByText(failed), answer).toBeFocused();
    }
    expect(await subscribed(page)).toBe("yes");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await answerOfPushService(page, "works");
    await stop.press("Enter");
    await expect(page.getByRole("main").getByRole("status")).toHaveText(new RegExp(stopped));
    await expect(page.getByRole("main").getByRole("status")).toBeFocused();
    await expect(stop).toHaveCount(0);
    expect(await subscribed(page)).toBeNull();
    await page.reload();
    await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
    await expect(stop).toHaveCount(0);
  }

  // Another account without push of its own gets the same choice. Its own browser is in the list.
  const { id } = await register(page, baseURL);
  await openWithPush(page, "/notifications/");
  await page.reload();
  await expect(page.getByRole("button", { name: "Удалить", exact: true })).toHaveCount(2);
  const stop = page.getByRole("button", { name: "Отключить уведомления в этом браузере" });
  await expect(stop).toHaveCount(0);
  await db.notificationSubscription.deleteMany({ where: { userId: id } });
  await page.reload();

  // Enabling and ending push change the same subscription, so each holds back the other.
  const enable = page.getByRole("button", { name: "Включить push в браузере" });
  await expect(stop).toBeEnabled();
  await page.evaluate(() => {
    Notification.requestPermission = () => new Promise((resolve) => (window.answer = resolve));
  });
  await enable.click();
  await expect(stop).toBeDisabled();
  await expect(enable).toBeDisabled();
  await page.evaluate(() => window.answer("denied"));
  await expect(enable).toBeEnabled();
  await answerOfPushService(page, "silent");
  await stop.click();
  await expect(enable).toBeDisabled();
  await expect(page.getByRole("main").getByText("не подтвердил")).toBeVisible();
  await expect(enable).toBeEnabled();

  await answerOfPushService(page, "works");
  await stop.click();
  await expect.poll(() => subscribed(page)).toBeNull();
});

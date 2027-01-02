import { createECDH } from "node:crypto";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const db = createPrismaClient();
const email = "notification-account-with-a-long-valid-address@example.test";
const localeEmail = "notification-locales@example.test";
const password = "correct horse battery staple";
const events = [
  "ARTIST_CANCELLED",
  "FESTIVAL_DATE_MOVED",
  "TICKETS_ON_SALE",
  "TICKETS_LOW",
  "TICKETS_SOLD_OUT",
  "TIMETABLE_PUBLISHED",
];

test.beforeAll(async () => {
  if (
    !process.env.DATABASE_URL ||
    !/(?:test|integration)/i.test(new URL(process.env.DATABASE_URL).pathname)
  ) {
    throw new Error("A test DATABASE_URL is required");
  }
  await db.notificationDelivery.deleteMany();
  await db.notificationEvent.deleteMany();
  await db.notificationSubscription.deleteMany();
  await db.notificationPreference.deleteMany();
  await db.session.deleteMany();
  await db.user.deleteMany({ where: { email: { in: [email, localeEmail] } } });
});

test.afterAll(async () => db.$disconnect());

test("canonical event values persist and authenticated mobile layout does not overflow", async ({
  page,
  baseURL,
}) => {
  const registration = await page.request.post("/api/auth/register", {
    headers: { origin: baseURL },
    data: { email, password },
  });
  expect(registration.status()).toBe(201);
  await db.user.update({ where: { email }, data: { emailVerifiedAt: new Date() } });

  await page.goto("/notifications/");
  await expect(
    page.getByRole("heading", { name: "Notification settings", exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator(".accountButton")).toHaveText(email);

  const selects = page.locator(".notificationForm select");
  const scopeSelect = selects.nth(0);
  const eventSelect = selects.nth(1);
  const channelSelect = selects.nth(2);
  const frequencySelect = selects.nth(3);
  const scopeOptions = await scopeSelect
    .locator("option")
    .evaluateAll((options) => options.map((option) => option.value).filter(Boolean));
  expect(scopeOptions.length).toBeGreaterThan(0);
  const eventOptions = await eventSelect
    .locator("option")
    .evaluateAll((options) => options.map((option) => option.value));
  expect(eventOptions).toEqual(["ARTIST_ADDED", ...events]);
  // Alert matching relies on the page saving festival slugs.
  expect(await db.festival.count({ where: { slug: { in: scopeOptions } } })).toBe(
    scopeOptions.length,
  );

  for (const [index, eventType] of events.entries()) {
    await eventSelect.selectOption(eventType);
    await scopeSelect.selectOption(index % 2 ? scopeOptions[0] : "");
    const channel = ["EMAIL", "TELEGRAM", "WEB_PUSH"][index % 3];
    await channelSelect.selectOption(channel);
    await frequencySelect.selectOption(["IMMEDIATE", "DAILY", "WEEKLY"][index % 3]);
    const responsePromise = page.waitForResponse(
      (response) =>
        response.url().includes("/api/notifications/preferences") &&
        response.request().method() === "PUT" &&
        response.status() === 200,
    );
    await page.getByRole("button", { name: "Save preference" }).click();
    const response = await responsePromise;
    expect(response.status(), `${eventType} should be accepted by the API`).toBe(200);
    expect((await response.json()).preference.eventType).toBe(eventType);
    await expect(page.getByRole("status")).toHaveText(
      channel === "EMAIL" ? "Saved." : /^Saved\. This channel is not connected\./,
    );
  }

  const persisted = await (await page.request.get("/api/notifications/preferences")).json();
  expect(new Set(persisted.preferences.map((preference) => preference.eventType))).toEqual(
    new Set(events),
  );
  expect(new Set(persisted.preferences.map((preference) => preference.channel))).toEqual(
    new Set(["EMAIL", "TELEGRAM", "WEB_PUSH"]),
  );
  expect(new Set(persisted.preferences.map((preference) => preference.frequency))).toEqual(
    new Set(["IMMEDIATE", "DAILY", "WEEKLY"]),
  );
  expect(
    new Set(
      persisted.preferences.map((preference) =>
        preference.festivalId === null ? "global" : "festival",
      ),
    ),
  ).toEqual(new Set(["global", "festival"]));

  for (const width of [320, 375, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const layout = await page.evaluate(() => ({
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      header: document.querySelector(".siteHeader")?.scrollWidth,
      account: document.querySelector(".accountMenu")?.scrollWidth,
    }));
    expect(layout.document, `${width}px: ${JSON.stringify(layout)}`).toBeLessThanOrEqual(
      layout.viewport,
    );
  }
});

test("operation feedback follows the selected German and Russian language", async ({
  page,
  baseURL,
}) => {
  const registration = await page.request.post("/api/auth/register", {
    headers: { origin: baseURL },
    data: { email: localeEmail, password },
  });
  expect(registration.status()).toBe(201);
  await db.user.update({ where: { email: localeEmail }, data: { emailVerifiedAt: new Date() } });

  await page.goto("/notifications/");
  await page.locator(".languagePicker select").selectOption("de");
  await expect(page).toHaveURL(/\/notifications\/$/);
  await expect(
    page.getByRole("heading", { name: "Benachrichtigungen", exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator(".notificationPage .eyebrow")).toHaveText("KONTO");
  await page.locator(".notificationForm select").nth(1).selectOption("ARTIST_ADDED");
  await page.locator(".notificationForm .primaryButton").click();
  await expect(page.getByRole("status")).toHaveText("Gespeichert.");
  const germanTest = page.getByRole("button", { name: "Test senden" });
  await germanTest.click();
  await expect(page.getByRole("status")).toHaveText("Test eingeplant.");
  await germanTest.click();
  await expect(page.getByRole("status")).toHaveText(
    "Bitte warte eine Minute und versuche es dann erneut.",
  );

  await page.locator(".languagePicker select").selectOption("ru");
  await expect(page).toHaveURL(/\/notifications\/$/);
  await expect(
    page.getByRole("heading", { name: "Настройки уведомлений", exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator(".notificationPage .eyebrow")).toHaveText("АККАУНТ");
  await page.locator(".notificationForm select").nth(1).selectOption("ARTIST_ADDED");
  await page.locator(".notificationForm .primaryButton").click();
  await expect(page.getByRole("status")).toHaveText("Сохранено.");
  await page.getByRole("button", { name: "Отправить тест" }).click();
  await expect(page.getByRole("status")).toHaveText("Подождите минуту и попробуйте ещё раз.");
});

test("canonical artist watches persist, disable and delete in EN/DE/RU on narrow and wide screens", async ({
  page,
  baseURL,
}) => {
  const email = "artist-watch453-browser@example.test";
  await db.user.deleteMany({ where: { email } });
  const artist = await db.artist.upsert({
    where: { slug: "watch453-browser-one" },
    update: {},
    create: {
      slug: "watch453-browser-one",
      name: "Watch453 Artist",
      origin: "Fixture A",
      aliases: [],
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  await db.artist.upsert({
    where: { slug: "watch453-browser-homonym" },
    update: {},
    create: {
      slug: "watch453-browser-homonym",
      name: "Watch453 Artist",
      origin: "Fixture B",
      aliases: [],
      genres: [],
      identityState: "LINKED",
      topTracks: [],
      recentSetlists: [],
      freshness: {},
    },
  });
  expect(
    (
      await page.request.post("/api/auth/register", {
        headers: { origin: baseURL },
        data: { email, password },
      })
    ).status(),
  ).toBe(201);
  await db.user.update({ where: { email }, data: { emailVerifiedAt: new Date() } });
  const locales = [
    {
      lang: "en",
      title: "Follow an artist across festivals",
      save: "Follow artist",
      disabled: "Disabled",
      remove: "Delete",
    },
    {
      lang: "de",
      title: "Künstler bei allen Festivals verfolgen",
      save: "Künstler folgen",
      disabled: "Inaktiv",
      remove: "Löschen",
    },
    {
      lang: "ru",
      title: "Следить за артистом на всех фестивалях",
      save: "Следить за артистом",
      disabled: "Отключено",
      remove: "Удалить",
    },
  ];
  for (const [index, locale] of locales.entries()) {
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/notifications/");
      await page.locator(".languagePicker select").selectOption(locale.lang);
      const form = page.getByRole("form", { name: locale.title });
      await expect(form).toBeVisible();
      const search = form.getByRole("textbox");
      await search.fill("Watch453");
      await expect(form.locator("select option")).toHaveCount(3);
      await search.focus();
      await page.keyboard.press("Tab");
      await expect(form.getByRole("combobox")).toBeFocused();
      await form.getByRole("combobox").selectOption(artist.id);
      await page.locator(".notificationForm select").nth(2).selectOption("EMAIL");
      const frequency = ["DAILY", "WEEKLY", "IMMEDIATE"][index];
      await page.locator(".notificationForm select").nth(3).selectOption(frequency);
      const response = page.waitForResponse(
        (r) =>
          r.url().includes("/api/notifications/preferences") &&
          r.request().method() === "PUT" &&
          r.status() !== 308,
      );
      await form.getByRole("button", { name: locale.save, exact: true }).click();
      expect((await response).status()).toBe(200);
      const preference = (await (await response).json()).preference;
      expect(preference.artistId).toBe(artist.id);
      expect(preference.festivalId).toBeNull();
      expect(preference.frequency).toBe(frequency);
      await page.reload();
      const row = page.locator(".preferenceRow").filter({ hasText: artist.slug });
      await expect(row).toHaveCount(1);
      const disable = page.waitForResponse(
        (r) =>
          r.url().includes("/api/notifications/preferences") &&
          r.request().method() === "PUT" &&
          r.status() !== 308,
      );
      await row.getByRole("button", { name: locale.disabled, exact: true }).click();
      expect((await (await disable).json()).preference.enabled).toBe(false);
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      const deleted = page.waitForResponse(
        (r) =>
          r.url().includes("/api/notifications/preferences") &&
          r.request().method() === "DELETE" &&
          r.status() !== 308,
      );
      await row.getByRole("button", { name: locale.remove, exact: true }).click();
      expect((await deleted).status()).toBe(200);
      await expect(row).toHaveCount(0);
    }
  }
  // Failed searches do not retain a stale selectable canonical ID.
  let searches = 0;
  await page.route("**/api/notifications/artists?**", (route) => {
    searches += 1;
    return route.fulfill({ status: 503, json: { error: "Fixture unavailable" } });
  });
  await page.locator(".artistWatchForm input").pressSequentially("Unavailable");
  await expect(page.locator(".artistWatchForm [role=alert]")).toBeVisible();
  // The form waits for a typing pause instead of searching after each character.
  expect(searches).toBeLessThan(4);
  await expect(page.locator(".artistWatchForm button")).toBeDisabled();
  await page.locator(".artistWatchForm input").fill("");
  await expect(page.locator(".artistWatchForm [role=status]")).toHaveCount(0);
});

test("a Telegram chat is connected through the bot link in EN/DE/RU", async ({ page, baseURL }) => {
  const email = "telegram-browser@example.test";
  await db.user.deleteMany({ where: { email } });
  const registration = { headers: { origin: baseURL }, data: { email, password } };
  expect((await page.request.post("/api/auth/register", registration)).status()).toBe(201);
  /** Stands in for Telegram, which delivers the message of this chat to the bot. */
  const say = async (id, text) => {
    const response = await page.request.post("/api/notifications/telegram/webhook/", {
      headers: { "x-telegram-bot-api-secret-token": "browser-test-webhook-secret" },
      data: { update_id: 1, message: { chat: { id, type: "private" }, text } },
    });
    return (await response.json()).text;
  };
  /** Sends the code of the shown link from this chat and comes back to the page. */
  const startBot = async (link, id) => {
    const code = new URL(await link.getAttribute("href")).searchParams.get("start");
    const answer = await say(id, `/start ${code}`);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    return answer;
  };
  const chats = page.locator(".channelRow").filter({ hasText: /…\d{4}/ });
  const status = page.locator(".notificationMessage");
  for (const [index, [lang, connect, open, connected, enabled]] of [
    ["en", "Connect Telegram", "Open the bot in Telegram", "Telegram is connected.", "Enabled"],
    ["de", "Telegram verbinden", "Bot in Telegram öffnen", "Telegram ist verbunden.", "Aktiv"],
    ["ru", "Подключить Telegram", "Открыть бота в Telegram", "Telegram подключён.", "Включено"],
  ].entries()) {
    const width = index ? 320 : 1280;
    await page.setViewportSize({ width, height: 900 });
    await chooseLanguage(page, lang);
    await page.goto("/notifications/");
    await page.locator(".languagePicker select").selectOption(lang);
    const button = page.getByRole("button", { name: connect, exact: true });
    await expect(button).toHaveAccessibleDescription(/10 .*\/stop/);
    await expect(button).toBeEnabled();
    await button.focus();
    await page.keyboard.press("Enter");
    const link = page.getByRole("link", { name: open, exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", /^https:\/\/t\.me\/BrowserFixtureBot\?start=/);
    await expect(status).toHaveText(/Telegram/);
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );

    expect(await startBot(link, 70_010 + index)).toMatch(/^This chat is connected/);
    await expect(chats).toHaveCount(1);
    await expect(chats).toContainText(`…001${index} · ${enabled}`);
    await expect(link).toHaveCount(0);
    await expect(status).toHaveText(connected);
    await expect(button).toBeFocused();
  }

  // The chat ends while this page still shows it. The next link appears at once.
  await say(70_012, "/stop");
  await page.getByRole("button", { name: "Подключить Telegram" }).click();
  const link = page.getByRole("link", { name: "Открыть бота в Telegram" });
  await expect(link).toBeVisible();
  await expect(chats).toHaveCount(0);

  // A used link stays away after its chat is deleted.
  await startBot(link, 70_013);
  await expect(chats).toContainText("чат …0013");
  await chats.getByRole("button", { name: "Удалить" }).click();
  await expect(chats).toHaveCount(0);
  await expect(link).toHaveCount(0);
  await db.user.deleteMany({ where: { email } });
});

test("push is enabled only after permission, and an old key is replaced", async ({
  page,
  baseURL,
}) => {
  const email = "push-browser@example.test";
  await db.user.deleteMany({ where: { email } });
  const registration = { headers: { origin: baseURL }, data: { email, password } };
  expect((await page.request.post("/api/auth/register", registration)).status()).toBe(201);
  // A test browser has no push service. The page gets a fixed answer of one, and an older key of the site.
  const p256dh = createECDH("prime256v1").generateKeys("base64url");
  await page.addInitScript(
    ([endpoint, keys]) => {
      window.pushCalls = [];
      window.pushPermission = "denied";
      Notification.requestPermission = async () => window.pushPermission;
      PushManager.prototype.getSubscription = async () => ({
        options: { applicationServerKey: new Uint8Array(65).buffer },
        unsubscribe: async () => window.pushCalls.push("unsubscribe"),
      });
      PushManager.prototype.subscribe = async (options) => {
        window.pushCalls.push(options.applicationServerKey.length);
        return { endpoint, toJSON: () => ({ endpoint, keys }) };
      };
    },
    ["https://fcm.googleapis.com/wp/browser-fixture", { p256dh, auth: "a".repeat(22) }],
  );
  const status = page.locator(".notificationMessage");
  for (const [lang, enable, denied, enabled] of [
    ["en", "Enable browser push", "The browser blocks", "enabled in this browser"],
    ["de", "Browser-Push aktivieren", "Der Browser blockiert", "in diesem Browser aktiv"],
    ["ru", "Включить push в браузере", "Браузер блокирует", "включены в этом браузере"],
  ]) {
    await chooseLanguage(page, lang);
    await page.goto("/notifications/");
    const button = page.getByRole("button", { name: enable, exact: true });
    await button.click();
    await expect(status).toContainText(denied);
    expect(await page.evaluate(() => window.pushCalls)).toEqual([]);
    await page.evaluate(() => (window.pushPermission = "granted"));
    await button.click();
    await expect(status).toContainText(enabled);
    expect(await page.evaluate(() => window.pushCalls)).toEqual(["unsubscribe", 65]);
  }
  const user = { email };
  expect(await db.notificationSubscription.count({ where: { user, channel: "WEB_PUSH" } })).toBe(1);

  // All tabs share the subscription, so enabling it waits for a tab that still ends push.
  const otherTab = await page.context().newPage();
  await otherTab.goto("/about/");
  const enable = page.getByRole("button", { name: "Включить push в браузере", exact: true });
  let free;
  await page.route(/\/api\/notifications\/subscriptions\/?$/, async (route) => {
    free = await otherTab.evaluate(() =>
      navigator.locks.request("browser-push", { mode: "shared", ifAvailable: true }, Boolean),
    );
    await route.continue();
  });
  await page.reload();
  await page.evaluate(() => (window.pushPermission = "granted"));
  await enable.click();
  await expect(status).toContainText("включены в этом браузере");
  expect(free, "no other tab can end push before it is saved").toBe(false);
  await otherTab.evaluate(() => {
    void navigator.locks.request("browser-push", () => new Promise(() => {}));
  });
  await enable.click();
  await expect(status).toContainText("Не удалось выполнить запрос.");
  expect(await page.evaluate(() => window.pushCalls)).toEqual(["unsubscribe", 65]);
  await otherTab.close();
});

test("the only available channel is preselected, and the others say why they are off", async ({
  page,
  baseURL,
}) => {
  test.slow();
  const email = "only-channel@example.test";
  const name = "Only Channel Artist";
  const slug = "only-channel-artist";
  const remove = async () => {
    await db.user.deleteMany({ where: { email } });
    await db.artist.deleteMany({ where: { slug } });
  };
  await remove();
  const lists = { aliases: [], genres: [], topTracks: [], recentSetlists: [] };
  const { id: artistId } = await db.artist.create({
    data: { slug, name, identityState: "LINKED", freshness: {}, ...lists },
  });
  const registration = { headers: { origin: baseURL }, data: { email, password } };
  expect((await page.request.post("/api/auth/register/", registration)).status()).toBe(201);
  let only;
  await page.route("**/api/notifications/status", async (route) => {
    const response = await route.fetch();
    const providers = { EMAIL: false, TELEGRAM: false, WEB_PUSH: false, [only]: true };
    await route.fulfill({ response, json: { ...(await response.json()), providers } });
  });
  const settings = page.locator(".notificationPage");
  const channels = settings.locator(".notificationGrid > section").first();
  const form = page.locator(".artistWatchForm");
  const follow = form.getByRole("button");
  /** Opens the settings of a server with this channel only, and chooses the artist. */
  const chooseArtist = async (channel) => {
    only = channel;
    await page.goto("/notifications/");
    await form.getByRole("textbox").fill(name);
    await form.getByRole("combobox").selectOption(artistId);
  };
  await page.setViewportSize({ width: 320, height: 900 });
  for (const [language, test, telegram, off, verify] of [
    ["en", "Send test", "Connect Telegram", "not available at the moment", "Verify your account"],
    ["de", "Test senden", "Telegram verbinden", "derzeit nicht verfügbar", "Bestätige deine Konto"],
    ["ru", "Отправить тест", "Подключить Telegram", "сейчас недоступны", "Подтвердите адрес"],
  ]) {
    await chooseLanguage(page, language);
    await chooseArtist("WEB_PUSH");
    const saved = page.waitForResponse(
      (response) => response.request().method() === "PUT" && response.status() === 200,
    );
    await follow.click();
    expect((await (await saved).json()).preference).toMatchObject({
      artistId,
      channel: "WEB_PUSH",
    });
    for (const button of [test, telegram])
      await expect(
        channels.getByRole("button", { name: button, exact: true }),
      ).toHaveAccessibleDescription(new RegExp(off));
    await expect(settings).not.toContainText(verify);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

    // An address that is not verified disables the button, and the form says so.
    await chooseArtist("EMAIL");
    await expect(follow).toBeDisabled();
    await expect(follow).toHaveAccessibleDescription(new RegExp(verify));
    await expect(form).toContainText(verify);
  }
  await page.unrouteAll({ behavior: "wait" });
  await remove();
});

test("no channel is called unavailable while its state is unknown", async ({ page, baseURL }) => {
  const email = "unknown-channels@example.test";
  await db.user.deleteMany({ where: { email } });
  const registration = { headers: { origin: baseURL }, data: { email, password } };
  expect((await page.request.post("/api/auth/register/", registration)).status()).toBe(201);
  let answer;
  await page.route("**/api/notifications/status", (route) => (answer = route));
  await page.goto("/notifications/");
  await expect.poll(() => Boolean(answer)).toBe(true);
  const settings = page.locator(".notificationPage");
  await expect(settings).toHaveText("Loading…");
  await answer.fulfill({ status: 500 });
  await expect(settings).toHaveText("Request failed.");
  await db.user.deleteMany({ where: { email } });
});

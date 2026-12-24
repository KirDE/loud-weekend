import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { expect, test } from "@playwright/test";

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

  await page.goto("/en/notifications/");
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
  // Alert matching relies on the page saving festival slugs.
  expect(await db.festival.count({ where: { slug: { in: scopeOptions } } })).toBe(
    scopeOptions.length,
  );

  for (const [index, eventType] of events.entries()) {
    await eventSelect.selectOption(eventType);
    await scopeSelect.selectOption(index % 2 ? scopeOptions[0] : "");
    await channelSelect.selectOption(["EMAIL", "TELEGRAM", "WEB_PUSH"][index % 3]);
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
    await expect(page.getByRole("status")).toHaveText("Saved.");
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

  await page.goto("/en/notifications/");
  await page.locator(".languagePicker select").selectOption("de");
  await expect(page).toHaveURL(/\/en\/notifications\/$/);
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
  await expect(page).toHaveURL(/\/en\/notifications\/$/);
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
      await page.goto(`/${locale.lang}/notifications/`);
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
  await page.route("**/api/notifications/artists?**", (route) =>
    route.fulfill({ status: 503, json: { error: "Fixture unavailable" } }),
  );
  await page.locator(".artistWatchForm input").fill("Unavailable");
  await expect(page.locator(".artistWatchForm [role=alert]")).toBeVisible();
  await expect(page.locator(".artistWatchForm .primaryButton")).toBeDisabled();
  await page.locator(".artistWatchForm input").fill("");
  await expect(page.locator(".artistWatchForm [role=status]")).toHaveCount(0);
});

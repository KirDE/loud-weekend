import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";

const db = createPrismaClient();
const email = "email-confirmation@example.test";
const locales = {
  en: {
    title: "Confirm your email address",
    confirm: "Confirm address",
    confirmed: "Your email address is confirmed.",
    invalid: "This link has expired, was already used or is incomplete.",
    failed: "The address could not be confirmed.",
    unconfirmed: "The mail service did not confirm sending. The email may still arrive.",
  },
  de: {
    title: "E-Mail-Adresse bestätigen",
    confirm: "Adresse bestätigen",
    confirmed: "Deine E-Mail-Adresse ist bestätigt.",
    invalid: "Dieser Link ist abgelaufen, wurde schon benutzt oder ist unvollständig.",
    failed: "Die Adresse konnte nicht bestätigt werden.",
    unconfirmed: "Der E-Mail-Dienst hat den Versand nicht bestätigt.",
  },
  ru: {
    title: "Подтвердите адрес почты",
    confirm: "Подтвердить адрес",
    confirmed: "Адрес почты подтверждён.",
    invalid: "Ссылка устарела, уже использована или скопирована не полностью.",
    failed: "Не удалось подтвердить адрес.",
    unconfirmed: "Почтовый сервис не подтвердил отправку.",
  },
};

test.beforeAll(() => {
  if (!/(?:test|integration)/i.test(new URL(process.env.DATABASE_URL ?? "none:").pathname))
    throw new Error("A test DATABASE_URL is required");
});
test.afterAll(async () => {
  await db.user.deleteMany({ where: { email } });
  await db.$disconnect();
});

for (const [language, copy] of Object.entries(locales))
  test(`the mailed link confirms the address only after a click (${language})`, async ({
    page,
    context,
    baseURL,
  }) => {
    await db.user.deleteMany({ where: { email } });
    const token = randomBytes(32).toString("base64url");
    const user = await db.user.create({
      data: {
        email,
        emailVerificationTokens: {
          create: {
            tokenHash: createHash("sha256").update(token).digest("hex"),
            expiresAt: new Date(Date.now() + 60_000),
          },
        },
      },
    });
    const verifiedAt = async () =>
      (await db.user.findUniqueOrThrow({ where: { id: user.id } })).emailVerifiedAt;
    await context.addCookies([{ name: "festival-radar-language", value: language, url: baseURL }]);
    const urls = [];
    page.on("request", (request) => urls.push(request.url(), request.headers().referer ?? ""));

    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`/notifications/confirm-email/#token=${token}`);
    await expect(page).toHaveTitle(`${copy.title} · Loud Weekend`);
    await expect(page.getByRole("heading", { name: copy.title, level: 1 })).toBeVisible();
    const button = page.getByRole("button", { name: copy.confirm });
    await expect(button).toBeEnabled();
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(width).toBeLessThanOrEqual(320);
    expect(await verifiedAt()).toBeNull();

    // A failed request keeps the link and lets the visitor try again.
    const confirmRoute = "**/api/auth/email-verification/confirm/";
    await page.route(confirmRoute, (route) => route.abort());
    await button.press("Enter");
    const failure = page.locator(".notificationMessage");
    await expect(failure).toContainText(copy.failed);
    await expect(failure).toBeFocused();
    await page.unroute(confirmRoute);

    await button.press("Enter");
    const success = page.locator(".notificationMessage");
    await expect(success).toHaveText(copy.confirmed);
    await expect(success).toBeFocused();
    await expect(button).toHaveCount(0);
    expect(await verifiedAt()).toBeInstanceOf(Date);

    // The same link again: a page explains it instead of raw JSON.
    await page.reload();
    await page.getByRole("button", { name: copy.confirm }).click();
    await expect(page.locator(".notificationMessage")).toContainText(copy.invalid);
    await expect(page.locator('.notificationPage a[href="/notifications/"]')).toBeVisible();
    expect(urls.filter((url) => decodeURIComponent(url).includes(token))).toEqual([]);
  });

test("the settings explain that a mail without an answer from the relay may still arrive", async ({
  page,
  baseURL,
}) => {
  await db.user.deleteMany({ where: { email } });
  const registration = await page.request.post("/api/auth/register", {
    headers: { origin: baseURL },
    data: { email, password: "correct horse battery staple" },
  });
  expect(registration.status()).toBe(201);
  await page.route("**/api/auth/email-verification/request**", (route) =>
    route.fulfill({ status: 502, json: { error: "Synthetic relay failure" } }),
  );
  await page.goto("/notifications/");
  for (const [language, copy] of Object.entries(locales)) {
    await page.locator(".languagePicker select").selectOption(language);
    await page.locator(".notificationGrid section").first().getByRole("button").first().click();
    await expect(page.getByRole("status")).toContainText(copy.unconfirmed);
  }
});

test("a link without its token is explained at once", async ({ page }) => {
  await page.goto("/notifications/confirm-email/");
  await expect(page.locator(".notificationMessage")).toContainText(locales.en.invalid);
  await expect(page.getByRole("button", { name: locales.en.confirm })).toHaveCount(0);
});

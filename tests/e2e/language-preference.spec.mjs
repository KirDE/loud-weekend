import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { LANGUAGE_KEY } from "../../lib/language-preference.ts";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

test.use({ serviceWorkers: "block" });

const submit = {
  en: ["Submit a festival", "Submit a festival · Loud Weekend"],
  de: ["Festival vorschlagen", "Festival vorschlagen · Loud Weekend"],
  ru: ["Предложить фестиваль", "Предложить фестиваль · Loud Weekend"],
};
const picker = (page) => page.locator(".languagePicker select");

/** The runs without a database must not reach the account API. */
const signedOut = (page) =>
  page.route("**/api/**", (route) =>
    route.fulfill({ status: 401, contentType: "application/json", body: "{}" }),
  );

async function hydrated(locator) {
  await expect
    .poll(() =>
      locator.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    )
    .toBe(true);
}

/** Changes the language with the control. The address and the document stay. */
async function choose(page, language) {
  await hydrated(picker(page));
  const url = page.url();
  await page.evaluate(() => (window.__document = "same"));
  await picker(page).selectOption(language);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => window.__document)).toBe("same");
}

const choices = (page) =>
  page.evaluate(
    (key) => [
      localStorage.getItem(key),
      document.cookie.match(new RegExp(`(?:^|; )${key}=([^;]*)`))?.[1] ?? null,
    ],
    LANGUAGE_KEY,
  );

/** Records every language and title that the visible page has had. */
async function watchLanguage(page) {
  await page.addInitScript(() => {
    window.__seen = new Set();
    const record = () => {
      const html = document.documentElement;
      if (html?.lang) window.__seen.add(html.lang);
      if (document.title) window.__seen.add(document.title);
    };
    new MutationObserver(record).observe(document, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (/hydrat|did(?:n't| not) match/i.test(message.text())) errors.push(message.text());
  });
  return { errors, seen: () => page.evaluate(() => [...window.__seen]) };
}

for (const [name, locale, chosen, language] of [
  ["the browser language", "de-DE", undefined, "de"],
  ["English without a supported browser language", "fr-FR", undefined, "en"],
  ["an earlier choice before the browser language", "de-DE", "ru", "ru"],
])
  test.describe(name, () => {
    test.use({ locale });
    test(
      `[no-db] the first HTML has ${name} and does not change afterwards`,
      { tag: "@smoke" },
      async ({ page }) => {
        await signedOut(page);
        if (chosen) await chooseLanguage(page, chosen);
        const { errors, seen } = await watchLanguage(page);
        const response = await page.goto("/submit/");
        const [heading, title] = submit[language];
        const html = await response.text();
        expect(html).toContain(`<html lang="${language}"`);
        expect(html).toContain(`<title>${title}</title>`);
        expect(html).toMatch(new RegExp(`<h1[^>]*>${heading}</h1>`));
        await hydrated(picker(page));
        await expect(picker(page)).toHaveValue(language);
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
        expect(await seen()).toEqual([language, title]);
        expect(errors).toEqual([]);
        expect(await choices(page)).toEqual(chosen ? [chosen, chosen] : [null, null]);
      },
    );
  });

test("[no-db] a choice keeps the address and unsaved input, and stays for later pages", async ({
  page,
}) => {
  await signedOut(page);
  await page.goto("/submit/?filter=keep&filter=second#main-content");
  const name = page.locator(".submissionForm [name=name]");
  await hydrated(name);
  await name.fill("Unsaved Festival");
  for (const language of ["de", "ru", "en", "ru"]) {
    await choose(page, language);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(submit[language][0]);
    await expect(page).toHaveTitle(submit[language][1]);
    expect(await choices(page)).toEqual([language, language]);
  }
  await expect(name).toHaveValue("Unsaved Festival");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://loudweekend.eu/submit/",
  );
  await page.reload();
  await expect(picker(page)).toHaveValue("ru");
  await page.locator('footer a[href="/about/"]').click();
  await expect(page).toHaveURL(/\/about\/$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(page).toHaveTitle("О Loud Weekend · Loud Weekend");
  await page.goBack();
  await expect(page).toHaveURL(/\/submit\/\?filter=keep&filter=second#main-content$/);
  await expect(page).toHaveTitle(submit.ru[1]);
});

test("[no-db] an open tab follows a choice in another one", async ({ page, context }) => {
  await signedOut(page);
  const other = await context.newPage();
  await signedOut(other);
  await other.goto("/submit/");
  await hydrated(picker(other));
  await page.goto("/submit/");
  await choose(page, "de");
  await expect(picker(other)).toHaveValue("de");
  await expect(other).toHaveTitle(submit.de[1]);
});

test(
  "[no-db] an old link opens the page without its language and chooses none",
  { tag: "@smoke" },
  async ({ page, request }) => {
    await signedOut(page);
    for (const language of ["de", "ru"]) {
      const answer = await request.get(`/${language}/submit?a=b%2Bc`, { maxRedirects: 0 });
      expect(answer.status()).toBe(308);
      expect(answer.headers().location).toMatch(/^(?:http:\/\/[^/]+)?\/submit\/\?a=b%2Bc$/);
      expect(answer.headers()["set-cookie"]).toBeUndefined();

      await page.goto(`/${language}/submit/?a=b%2Bc#main-content`);
      await expect(page).toHaveURL(/:\d+\/submit\/\?a=b%2Bc#main-content$/);
      await hydrated(picker(page));
      await expect(picker(page)).toHaveValue("en");
      expect(await choices(page)).toEqual([null, null]);
    }
  },
);

test("[no-db] the language that an earlier version saved does not count", async ({ page }) => {
  await signedOut(page);
  await page.addInitScript(() => {
    localStorage.setItem("festival-radar-language", "ru");
    document.cookie = "festival-radar-language=ru; Path=/";
  });
  await page.goto("/submit/");
  await page.reload();
  await hydrated(picker(page));
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(picker(page)).toHaveValue("en");
});

for (const [blocked, block] of [
  [
    "local storage",
    () =>
      Object.defineProperty(window, "localStorage", {
        get: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
      }),
  ],
  [
    "cookies",
    () =>
      Object.defineProperty(document, "cookie", {
        get: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
        set: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
      }),
  ],
])
  test(`[no-db] a choice survives a reload with blocked ${blocked}`, async ({ page }) => {
    await signedOut(page);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(block);
    await page.goto("/submit/?keep=query#main-content");
    await choose(page, "ru");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");
    await expect(picker(page)).toHaveValue("ru");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(submit.ru[0]);
    await expect(page).toHaveURL(/\/submit\/\?keep=query#main-content$/);
    expect(errors).toEqual([]);
  });

test("a choice keeps the filters of the festival list", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  await page.locator(".search input").fill("Synthetic Alpine");
  await expect(page.locator(".festivalCard")).toHaveCount(1);
  await choose(page, "de");
  await expect(page.locator(".search input")).toHaveValue("Synthetic Alpine");
  await expect(page.locator(".festivalCard")).toHaveCount(1);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /europäische/);
});

test.describe("with an account", () => {
  const password = "synthetic disposable password";
  let db;
  let user;

  test.beforeEach(async ({ request }) => {
    requireLocalDisposableDatabase(process.env.DATABASE_URL);
    db = createPrismaClient();
    const email = `browser-language-${randomUUID()}@example.test`;
    const registration = await request.post("/api/auth/register/", {
      headers: { origin: "http://localhost:3245" },
      data: { email, password },
    });
    expect(registration.status()).toBe(201);
    ({ user } = await registration.json());
  });
  test.afterEach(async () => {
    await db.user.delete({ where: { id: user.id } });
    await db.$disconnect();
  });
  const save = (language) => db.user.update({ where: { id: user.id }, data: { language } });
  const saved = async () => (await db.user.findUniqueOrThrow({ where: { id: user.id } })).language;

  async function signIn(page) {
    await page.locator(".accountButton").click();
    const form = page.locator(".accountPopover form").filter({ has: page.locator("[name=email]") });
    await form.locator("[name=email]").fill(user.email);
    await form.locator("[name=password]").fill(password);
    await form.locator("[type=submit]").click();
    await expect(page.locator(".accountButton")).toHaveText(user.email);
  }

  test(
    "the account setting comes first, and signing out returns to the choice of the browser",
    { tag: "@smoke" },
    async ({ page }) => {
      test.slow();
      await save("ru");
      await chooseLanguage(page, "de");
      await page.goto("/submit/");
      await expect(picker(page)).toHaveValue("de");
      const url = page.url();
      await signIn(page);
      await expect(page.locator("html")).toHaveAttribute("lang", "ru");
      await expect(page).toHaveTitle(submit.ru[1]);
      expect(page.url()).toBe(url);
      expect(await saved()).toBe("ru");

      const { errors, seen } = await watchLanguage(page);
      await page.reload();
      await hydrated(picker(page));
      await expect(picker(page)).toHaveValue("ru");
      expect(await seen()).toEqual(["ru", submit.ru[1]]);
      expect(errors).toEqual([]);
      expect(await choices(page)).toEqual(["de", "de"]);

      await page.locator(".accountButton").click();
      await page.getByRole("button", { name: "Выйти", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("lang", "de");
      await expect(page).toHaveTitle(submit.de[1]);
      await expect(page.locator(".accountButton")).toHaveText("Konto");
    },
  );

  test("the first sign-in saves the choice of the browser in the account", async ({ page }) => {
    await page.goto("/submit/");
    await signIn(page);
    expect(await saved(), "the browser language is not a choice").toBeNull();
    await page.context().clearCookies();
    await page.reload();
    await choose(page, "de");
    await signIn(page);
    expect(await saved()).toBe("de");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
  });

  test("an open tab follows a choice that the account saves late", async ({ page, context }) => {
    await save("en");
    await page.goto("/submit/");
    await signIn(page);
    const other = await context.newPage();
    await other.goto("/submit/");
    await other.waitForLoadState("networkidle");
    const late = Promise.withResolvers();
    await page.route("**/api/auth/language/", async (route) => {
      await late.promise;
      await route.continue();
    });
    // The router can also abort a request as soon as it has read the whole answer.
    const early = Promise.race(
      ["requestfinished", "requestfailed"].map((end) =>
        other.waitForEvent(end, (request) => request.url().includes("_rsc=")),
      ),
    );
    await picker(page).selectOption("de");
    await early;
    await expect(picker(other)).toHaveValue("de");
    await expect(other).toHaveTitle(submit.en[1]);
    late.resolve();
    await expect(other).toHaveTitle(submit.de[1]);
    await expect(picker(other)).toHaveValue("de");
  });

  test("a choice reaches the account and never overwrites a change on another device", async ({
    page,
  }) => {
    await page.goto("/submit/");
    await signIn(page);
    await choose(page, "de");
    await choose(page, "ru");
    await expect.poll(saved).toBe("ru");
    await expect(page).toHaveTitle(submit.ru[1]);

    await save("en");
    const answer = page.waitForResponse("**/api/auth/language/");
    await picker(page).selectOption("de");
    expect((await answer).status()).toBe(409);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(
      page.getByText("Your account already has a different language setting."),
    ).toBeVisible();
    expect(await saved()).toBe("en");
    await choose(page, "de");
    await expect.poll(saved).toBe("de");
  });
});

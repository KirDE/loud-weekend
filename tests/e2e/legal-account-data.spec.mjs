import { test, expect } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const labels = {
  en: ["Legal notice", "Privacy policy"],
  de: ["Impressum", "Datenschutzerklärung"],
  ru: ["Сведения о владельце сайта", "Политика конфиденциальности"],
};

for (const [locale, [impressum, privacy]] of Object.entries(labels)) {
  test(`footer opens the right notices in ${locale}`, async ({ page }) => {
    await page.setViewportSize(
      locale === "de" ? { width: 360, height: 800 } : { width: 1100, height: 900 },
    );
    await chooseLanguage(page, locale);
    await page.goto("/about/");
    const footer = page.getByRole("contentinfo");
    await footer.getByRole("link", { name: impressum }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/impressum\/$/);
    await expect(page.getByRole("heading", { name: impressum })).toBeVisible();
    await expect(page.getByText(`Synthetic operator (${locale})`)).toBeVisible();
    await footer.getByRole("link", { name: privacy }).click();
    await expect(page).toHaveURL(/\/privacy\/$/);
    await expect(page.getByRole("heading", { name: privacy })).toBeVisible();
    await expect(page.getByText(`Synthetic disclosure (${locale})`)).toBeVisible();
  });
}

test("a notice follows a choice that only local storage holds", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(document, "cookie", { get: () => "", set: () => {} }),
  );
  await page.goto("/privacy/");
  await expect(page.getByText("Synthetic disclosure (en)")).toBeVisible();
  await page.locator(".languagePicker select").selectOption("de");
  await expect(page.getByText("Synthetic disclosure (de)")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: labels.de[1] })).toBeVisible();
  await expect(page.getByText("Synthetic disclosure (de)")).toBeVisible();
});

test("account settings require sign-in and explicit confirmation before erasure", async ({
  page,
}) => {
  await page.goto("/account-data/");
  await expect(page.getByText("Sign in to manage your account data.")).toBeVisible();
  const email = `browser-erasure-${Date.now()}@example.test`;
  const account = await page.request.post("/api/auth/register/", {
    headers: { origin: "http://localhost:3245" },
    data: { email, password: "Disposable fixture password 430" },
  });
  expect(account.status()).toBe(201);
  await page.goto("/about/");
  await page.getByRole("button", { name: email, exact: true }).click();
  await page.getByRole("link", { name: "Account data" }).click();
  await expect(page.getByRole("heading", { name: "Account data" })).toBeVisible();

  const deletion = page.getByRole("button", { name: "Delete account" });
  await expect(deletion).toBeDisabled();
  await page.getByRole("checkbox", { name: "I understand that this cannot be undone." }).check();
  await deletion.click();
  const success = page.getByRole("status").filter({ hasText: "Your account has been deleted." });
  await expect(success).toBeFocused();
  expect((await page.request.get("/api/auth/me/")).status()).toBe(401);
});

test("page-view analytics are off until enabled and stop on withdrawal", async ({ page }) => {
  const seen = [];
  await page.route("**/api/analytics/page-view/", (route) => {
    seen.push(route.request().postDataJSON().path);
    return route.fulfill({ status: 204 });
  });
  const choice = page.getByRole("checkbox", { name: "Allow optional analytics" });
  await page.goto("/about/");
  await expect(choice).toBeEnabled();
  await expect(choice).not.toBeChecked();
  expect(seen).toEqual([]);

  await choice.check();
  await page.goto("/faq/");
  await expect.poll(() => seen).toEqual(["/faq/"]);
  await expect(choice).toBeChecked();
  await choice.uncheck();
  await page.goto("/about/");
  await expect(choice).not.toBeChecked();
  expect(seen).toEqual(["/faq/"]);
});

test("the account data page has one address and is not indexed", async ({ page }) => {
  for (const locale of ["en", "de", "ru"]) {
    await chooseLanguage(page, locale);
    await page.goto("/account-data/");
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      "https://loudweekend.eu/account-data/",
    );
    await expect(page.locator("link[hreflang]")).toHaveCount(0);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
      "content",
      "noindex, nofollow",
    );
  }
});

test("footer reflects analytics withdrawal and renewed consent across tabs", async ({
  page,
  context,
}) => {
  await context.route("**/api/analytics/page-view/", (route) => route.fulfill({ status: 204 }));
  const other = await context.newPage();
  const choice = (tab) => tab.getByRole("checkbox", { name: "Allow optional analytics" });
  await page.goto("/about/");
  await other.goto("/about/");
  await choice(page).check();
  await expect(choice(other)).toBeChecked();
  await choice(page).uncheck();
  await expect(choice(other)).not.toBeChecked();
  await choice(other).check();
  await expect(choice(page)).toBeChecked();
});

import { test, expect } from "@playwright/test";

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
    await page.goto(`/${locale}/about/`);
    const footer = page.getByRole("contentinfo");
    await footer.getByRole("link", { name: impressum }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${locale}/impressum/$`));
    await expect(page.getByRole("heading", { name: impressum })).toBeVisible();
    await expect(page.getByText(`Synthetic operator (${locale})`)).toBeVisible();
    await footer.getByRole("link", { name: privacy }).click();
    await expect(page).toHaveURL(new RegExp(`/${locale}/privacy/$`));
    await expect(page.getByRole("heading", { name: privacy })).toBeVisible();
    await expect(page.getByText(`Synthetic disclosure (${locale})`)).toBeVisible();
  });
}

test("account settings require sign-in and explicit confirmation before erasure", async ({
  page,
}) => {
  await page.goto("/en/account-data/");
  await expect(page.getByText("Sign in to manage your account data.")).toBeVisible();
  const email = `browser-erasure-${Date.now()}@example.test`;
  const account = await page.request.post("/api/auth/register/", {
    headers: { origin: "http://localhost:3245" },
    data: { email, password: "Disposable fixture password 430" },
  });
  expect(account.status()).toBe(201);
  await page.goto("/en/about/");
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
  await page.goto("/en/about/");
  await expect(choice).toBeEnabled();
  await expect(choice).not.toBeChecked();
  expect(seen).toEqual([]);

  await choice.check();
  await page.goto("/en/faq/");
  await expect.poll(() => seen).toEqual(["/en/faq/"]);
  await expect(choice).toBeChecked();
  await choice.uncheck();
  await page.goto("/en/about/");
  await expect(choice).not.toBeChecked();
  expect(seen).toEqual(["/en/faq/"]);
});

test("all account data locales declare reciprocal alternates without allowing indexing", async ({
  page,
}) => {
  for (const locale of ["en", "de", "ru"]) {
    await page.goto(`/${locale}/account-data/`);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      new RegExp(`/${locale}/account-data/$`),
    );
    for (const alternate of ["en", "de", "ru", "x-default"]) {
      const language = alternate === "x-default" ? "en" : alternate;
      await expect(page.locator(`link[rel="alternate"][hreflang="${alternate}"]`)).toHaveAttribute(
        "href",
        new RegExp(`/${language}/account-data/$`),
      );
    }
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
  await page.goto("/en/about/");
  await other.goto("/en/about/");
  await choice(page).check();
  await expect(choice(other)).toBeChecked();
  await choice(page).uncheck();
  await expect(choice(other)).not.toBeChecked();
  await choice(other).check();
  await expect(choice(page)).toBeChecked();
});

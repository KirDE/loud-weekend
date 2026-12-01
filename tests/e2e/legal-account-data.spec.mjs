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

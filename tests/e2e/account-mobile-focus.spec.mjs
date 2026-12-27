import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const accountNames = { en: "Account", de: "Konto", ru: "Аккаунт" };

for (const [lang, name] of Object.entries(accountNames)) {
  for (const width of [320, 375, 390, 768])
    test(`${lang}: account disclosure keyboard flow at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.route("**/api/auth/me", (route) =>
        route.fulfill({ status: 401, json: { error: "signed out" } }),
      );
      await chooseLanguage(page, lang);
      await page.goto("/");
      const trigger = page.getByRole("button", { name, exact: true });
      await expect(trigger).toBeEnabled();
      await trigger.focus();
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Enter");
      const popover = page.getByRole("region", { name, exact: true });
      await expect(popover).toBeVisible();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Tab");
      await expect(popover.getByRole("tab").first()).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(popover).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAttribute("aria-expanded", "false");

      await page.keyboard.press("Space");
      await expect(popover).toBeVisible();
      const box = await popover.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await popover.locator(".accountClose").click();
      await expect(trigger).toBeFocused();
    });
}

test("a stalled session check does not trap the account disclosure", async ({ page }) => {
  await page.route("**/api/auth/me", () => {
    // Leave the session request unanswered so the client must time out.
  });
  const request = page.waitForRequest("**/api/auth/me");
  await page.goto("/");
  await request;
  const trigger = page.getByRole("button", { name: "Account", exact: true });
  await expect(trigger).toBeEnabled({ timeout: 10_000 });
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "Account", exact: true })).toBeVisible();
});

test("the account disclosure recovers from a stalled session check without AbortSignal.any", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(AbortSignal, "any");
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let sessionRequested = false;
  await page.route("**/api/auth/me", () => {
    sessionRequested = true;
    // Leave the session request unanswered so readiness depends on the timeout.
  });
  await page.goto("/");
  expect(await page.evaluate(() => typeof AbortSignal.any)).toBe("undefined");
  const trigger = page.getByRole("button", { name: "Account", exact: true });
  await expect(trigger).toBeEnabled({ timeout: 10_000 });
  expect(sessionRequested).toBe(true);
  await trigger.click();
  await expect(page.getByRole("region", { name: "Account", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

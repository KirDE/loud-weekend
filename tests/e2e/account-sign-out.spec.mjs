import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("signing out emits one account invalidation event", { tag: "@smoke" }, async ({ page }) => {
  const email = `sign-out-${randomUUID()}@example.test`;
  const registration = await page.request.post("/api/auth/register/", {
    headers: { origin: "http://localhost:3245" },
    data: { email, password: "synthetic sign-out test password" },
  });
  expect(registration.status()).toBe(201);
  await page.goto("/en/planner/");
  const account = page.locator(".accountButton");
  await expect(account).toHaveText(email);

  await page.evaluate(() => {
    window.addEventListener("loud-weekend-signed-out", () => {
      const count = Number(sessionStorage.getItem("signed-out-events") ?? 0);
      sessionStorage.setItem("signed-out-events", String(count + 1));
    });
  });
  await account.click();
  const [logout] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/auth/logout/" &&
        response.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Sign out", exact: true }).click(),
  ]);
  expect(logout.status()).toBe(204);
  await expect(account).toHaveText("Account");
  expect(await page.evaluate(() => sessionStorage.getItem("signed-out-events"))).toBe("1");
  expect((await page.request.get("/api/auth/me/")).status()).toBe(401);
});

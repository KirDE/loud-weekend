import { expect, test } from "@playwright/test";

const copy = {
  en: [
    "I agree to share my festival attendance.",
    "Create public plan link",
    "Revoke public plan link",
  ],
  de: [
    "Ich möchte meine Teilnahmeangaben teilen.",
    "Öffentlichen Plan-Link erstellen",
    "Öffentlichen Plan-Link widerrufen",
  ],
  ru: [
    "Я согласен поделиться отметками об участии.",
    "Создать публичную ссылку на план",
    "Отозвать публичную ссылку на план",
  ],
};

for (const [language, [consent, create, revoke]] of Object.entries(copy)) {
  test(`owner consents to attendance sharing and revokes the link in ${language}`, async ({
    page,
  }) => {
    const user = { id: "fixture-account", email: "fixture@example.test" };
    let share = null;
    await page.route("**/api/auth/me", (route) => route.fulfill({ json: { user } }));
    await page.route("**/api/sync/**", (route) => {
      const isPlan = /\/plans\/?$/.test(new URL(route.request().url()).pathname);
      return route.fulfill({
        json: {
          document: isPlan
            ? {
                id: "fixture-plan",
                kind: "FESTIVAL_PLANS",
                userId: user.id,
                revision: 1,
                payload: {},
              }
            : null,
        },
      });
    });
    await page.route(/\/api\/share\/?$/, async (route) => {
      const request = route.request();
      expect(request.headers()["x-sync-account"]).toBe(user.id);
      if (request.method() === "POST") {
        expect(request.postDataJSON()).toEqual({
          documentId: "fixture-plan",
          consent: "festival-attendance-v1",
          expiresAt: null,
        });
        share = { slug: "plan1-abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z" };
      } else if (request.method() === "DELETE") {
        share = null;
      }
      await route.fulfill({ json: { share } });
    });
    await page.goto(`/${language}/planner/`);
    const createLink = page.getByRole("button", { name: create, exact: true });
    await expect(createLink).toBeDisabled();
    await page.getByRole("checkbox", { name: consent }).check();
    await createLink.click();
    const revokeLink = page.getByRole("button", { name: revoke, exact: true });
    await expect(revokeLink).toBeVisible();
    await page.reload();
    await expect(revokeLink).toBeVisible();
    await revokeLink.click();
    await expect(revokeLink).toHaveCount(0);
    await expect(createLink).toBeDisabled();
  });
}

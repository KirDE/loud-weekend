import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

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
          consent: "festival-attendance-v2",
          expiresAt: null,
        });
        share = { slug: "plan2-abcdefghijklmnopqrstuvwx", expiresAt: "2030-01-01T00:00:00.000Z" };
      } else if (request.method() === "DELETE") {
        share = null;
      }
      await route.fulfill({ json: { share } });
    });
    await chooseLanguage(page, language);
    await page.goto("/planner/");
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

test("the first plan link saves attendance for other seasons before it is created", async ({
  page,
}) => {
  const seasonAttendance = { "2028:synthetic-fest": "maybe" };
  const user = { id: "fixture-account", email: "fixture@example.test" };
  const kinds = { plans: "FESTIVAL_PLANS", "season-attendance": "SEASON_ATTENDANCE" };
  const writes = [];
  await page.addInitScript(
    (state) => localStorage.setItem("festival-radar-planner-v1", JSON.stringify(state)),
    { seasonAttendance },
  );
  await page.route("**/api/auth/me", (route) => route.fulfill({ json: { user } }));
  await page.route("**/api/sync/**", (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fulfill({ json: { document: null } });
    const name = new URL(request.url()).pathname.split("/").filter(Boolean).at(-1);
    const { payload } = request.postDataJSON();
    writes.push([name, payload]);
    const document = { id: name, kind: kinds[name], userId: user.id, revision: 1, payload };
    return route.fulfill({ json: { document } });
  });
  await page.route(/\/api\/share\/?$/, (route) => {
    if (route.request().method() === "POST") writes.push(["share"]);
    return route.fulfill({ json: { share: null } });
  });
  await page.goto("/planner/");
  await page.getByRole("checkbox", { name: copy.en[0] }).check();
  await page.getByRole("button", { name: copy.en[1], exact: true }).click();
  await expect.poll(() => writes.at(-1)).toEqual(["share"]);
  expect(writes).toEqual([
    ["plans", { attendance: {} }],
    ["season-attendance", { seasonAttendance }],
    ["share"],
  ]);
});

test("a signed-in visitor downloads the account data from a shared plan", async ({
  page,
  baseURL,
}) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const email = `shared-plan-${randomUUID()}@example.test`;
  try {
    const registration = await page.request.post("/api/auth/register/", {
      headers: { origin: baseURL },
      data: { email, password: "synthetic-test-password" },
    });
    const { user } = await registration.json();
    const slug = `plan2-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    await db.syncDocument.create({
      data: {
        userId: user.id,
        kind: "FESTIVAL_PLANS",
        payload: { attendance: { "synthetic-fest": "going" } },
        shareLink: {
          create: { slug, userId: user.id, expiresAt: new Date(Date.now() + 86_400_000) },
        },
      },
    });
    await page.goto(`/share/${slug}/`);
    await expect(page.getByRole("heading", { level: 1, name: "Shared plan" })).toBeVisible();
    await page.getByRole("button", { name: email, exact: true }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download account data (JSON)", exact: true }).click();
    expect((await download).suggestedFilename()).toBe("loud-weekend-account-data.json");
    await expect(page).toHaveURL(`/share/${slug}/`);
  } finally {
    await db.user.deleteMany({ where: { email } });
    await db.$disconnect();
  }
});

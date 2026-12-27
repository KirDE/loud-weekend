import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const db = createPrismaClient();
const email = "saved-alerts@example.test";
const slug = "sample-artist";
const route = "/api/notifications/preferences/batch/";

test.beforeAll(async () => {
  if (!/(?:test|integration)/i.test(new URL(process.env.DATABASE_URL ?? "").pathname))
    throw new Error("A test DATABASE_URL is required");
  await db.user.deleteMany({ where: { email } });
  await db.artist.update({ where: { slug }, data: { identityState: "LINKED" } });
});

test.afterAll(async () => {
  await db.artist.update({ where: { slug }, data: { identityState: "UNRESOLVED" } });
  await db.user.deleteMany({ where: { email } });
  await db.$disconnect();
});

test("alerts for saved festivals and artists are saved and turned off in one step", async ({
  page,
  baseURL,
}) => {
  const batch = {
    festivalIds: ["synthetic-west"],
    eventTypes: ["TICKETS_LOW"],
    artistSlugs: [],
    channel: "EMAIL",
    frequency: "DAILY",
  };
  const put = async (data, origin = baseURL) =>
    (await page.request.put(route, { headers: { origin }, data })).status();
  expect(await put(batch)).toBe(401);
  const registration = await page.request.post("/api/auth/register/", {
    headers: { origin: baseURL },
    data: { email, password: "correct horse battery staple" },
  });
  expect(registration.status()).toBe(201);
  expect(await put(batch)).toBe(409);
  const { id: userId } = await db.user.update({
    where: { email },
    data: { emailVerifiedAt: new Date() },
  });
  expect(await put(batch, "https://foreign.example")).toBe(403);
  expect(await put({ ...batch, festivalIds: ["synthetic-west", "missing-festival"] })).toBe(400);
  expect(await db.notificationPreference.count({ where: { userId } })).toBe(0);

  await page.addInitScript(() =>
    localStorage.setItem(
      "festival-radar-planner-v1",
      JSON.stringify({
        favoriteFestivals: ["synthetic-alpine", "synthetic-west", "synthetic-south"],
        favoriteArtists: ["artist:sample-artist", "artist:unlisted-artist"],
      }),
    ),
  );
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/planner/");
  await page.getByRole("link", { name: "Alerts for my saved festivals" }).click();
  await page.waitForURL("**/notifications/");

  const section = page.getByRole("region", { name: "Alerts for my saved festivals" });
  const save = section.getByRole("button", { name: "Save these alerts" });
  await expect(section).toContainText("Festivals: 3 · Kinds: 0 · Artists: 0 · Alerts in total: 0.");
  await expect(section).toContainText("verified artist profile in the catalogue: unlisted-artist");
  await expect(save).toBeDisabled();

  await section.getByRole("checkbox", { name: "Synthetic South" }).press("Space");
  const kinds = section.getByRole("group", { name: "Kinds of alerts" });
  await kinds.getByRole("checkbox", { name: "All (7)" }).press("Space");
  await kinds.getByRole("checkbox", { name: "Tickets low" }).press("Space");
  await section.getByRole("checkbox", { name: "Sample Artist" }).press("Space");
  await section.getByLabel("Frequency").selectOption("DAILY");
  await expect(section).toContainText(
    "Festivals: 2 · Kinds: 6 · Artists: 1 · Alerts in total: 13.",
  );
  await expect(section).not.toContainText("Already saved");
  await expect(save).toBeEnabled();
  // The page has one result message. Both forms next to it must bring it into view.
  const result = page.getByRole("status");
  const requests = "**/api/notifications/preferences**";
  await page.route(requests, (request) =>
    request.fulfill({ status: 500, json: { error: "Fixture failure" } }),
  );
  await save.press("Enter");
  await expect(result).toHaveText("Request failed.");
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(result).toBeFocused();
  await page.getByRole("button", { name: "Save preference" }).click();
  await expect(result).toHaveText("Request failed.");
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(result).toBeFocused();
  await page.unroute(requests);
  await save.press("Enter");
  await expect(result).toHaveText("Saved.");
  await expect(section).toContainText(
    "Already saved: 13. Existing alerts are turned on again and change to “Daily”.",
  );
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(result).toBeFocused();
  await expect(page.locator(".preferenceRow")).toHaveCount(13);
  expect(
    await db.notificationPreference.groupBy({
      by: ["festivalId", "frequency"],
      where: { userId, enabled: true },
      _count: true,
      orderBy: { festivalId: "asc" },
    }),
  ).toEqual([
    { festivalId: "synthetic-alpine", frequency: "DAILY", _count: 6 },
    { festivalId: "synthetic-west", frequency: "DAILY", _count: 6 },
  ]);
  expect(await db.artistWatch.count({ where: { userId, enabled: true } })).toBe(1);

  for (const [language, title] of [
    ["de", "Benachrichtigungen zu meinen gespeicherten Festivals"],
    ["ru", "Уведомления о моих сохранённых фестивалях"],
    ["en", "Alerts for my saved festivals"],
  ]) {
    await chooseLanguage(page, language);
    await page.goto("/notifications/");
    await page.locator(".languagePicker select").selectOption(language);
    const form = page.getByRole("region", { name: title });
    await expect(form.getByRole("checkbox")).toHaveCount(14);
    await expect(form.getByRole("button", { name: /\(13\)$/ })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      360,
    );
  }

  await section.getByRole("button", { name: /^Turn off alerts .* \(13\)$/ }).press("Enter");
  await expect(section.getByRole("button", { name: /^Turn off alerts/ })).toHaveCount(0);
  await expect(result).toBeInViewport({ ratio: 1 });
  await expect(result).toBeFocused();
  expect(await db.notificationPreference.count({ where: { userId, enabled: true } })).toBe(0);
  expect(await db.artistWatch.count({ where: { userId, enabled: true } })).toBe(0);
});

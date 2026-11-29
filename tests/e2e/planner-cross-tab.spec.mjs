import { expect, test } from "@playwright/test";

const key = "festival-radar-planner-v1";
const savedRow = (page) => page.locator(".planList article").first();
const attendance = (page) => savedRow(page).getByRole("combobox");

async function openTabs(context, page) {
  // Deliberately model a background tab that hasn't processed its storage event yet.
  await context.addInitScript(() => {
    const deliver = window.addEventListener;
    window.addEventListener = function (type, listener, options) {
      if (type !== "storage") return deliver.call(this, type, listener, options);
      return deliver.call(
        this,
        type,
        (event) => {
          if (!window.deferPlannerStorageEvent) listener.call(this, event);
        },
        options,
      );
    };
  });
  await page.goto("/en/planner/");
  await page.evaluate((key) => {
    localStorage.setItem(
      key,
      JSON.stringify({ favoriteFestivals: ["synthetic-fest"], favoriteArtists: ["old-artist"] }),
    );
  }, key);
  await page.reload();
  await expect(attendance(page)).toBeEnabled();
  const other = await context.newPage();
  await other.goto("/en/planner/");
  await expect(attendance(other)).toBeEnabled();
  return other;
}

async function snapshot(page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
}

test("a stale attendance edit preserves another tab's removal", async ({ context, page }) => {
  const other = await openTabs(context, page);
  await other.evaluate(() => (window.deferPlannerStorageEvent = true));
  await page.goto("/en/planner/artists/");
  await page
    .getByRole("button", { name: /remove/i })
    .first()
    .click();
  await expect.poll(async () => (await snapshot(page)).favoriteArtists).toEqual([]);

  await attendance(other).selectOption("maybe");
  await expect.poll(async () => (await snapshot(other)).attendance["synthetic-fest"]).toBe("maybe");
  expect((await snapshot(other)).favoriteArtists).toEqual([]);
  await other.reload();
  await expect(attendance(other)).toHaveValue("maybe");
});

test("another tab's attendance propagates without a replay", async ({ context, page }) => {
  const other = await openTabs(context, page);
  await attendance(other).selectOption("going");
  await expect(attendance(page)).toHaveValue("going");
  await attendance(page).selectOption("");
  await expect(attendance(other)).toHaveValue("");
  expect((await snapshot(other)).attendance).toEqual({});
});

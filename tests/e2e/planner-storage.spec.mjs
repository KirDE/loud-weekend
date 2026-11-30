import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

const storageKey = "festival-radar-planner-v1";
const previous = { favoriteFestivals: ["synthetic-fest"], playlistFestivals: ["synthetic-fest"] };
const labels = {
  en: {
    clear: "Clear local data",
    reset: "Reset local plan",
    backup: "Download plan backup (.json)",
    warning: "This tab could not read the saved plan",
  },
  de: {
    clear: "Lokale Daten löschen",
    reset: "Lokalen Plan zurücksetzen",
    backup: "Plansicherung herunterladen (.json)",
    warning: "Der gespeicherte Plan konnte nicht gelesen werden",
  },
  ru: {
    clear: "Удалить локальные данные",
    reset: "Сбросить локальный план",
    backup: "Скачать резервную копию плана (.json)",
    warning: "Не удалось прочитать сохранённый план",
  },
};

async function mockStorage(page, failure) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/auth/me*", (route) => route.fulfill({ status: 401, json: {} }));
  await page.addInitScript(
    ({ key, seed, failure }) => {
      const read = Storage.prototype.getItem;
      const write = Storage.prototype.setItem;
      if (read.call(localStorage, key) === null)
        write.call(localStorage, key, JSON.stringify(seed));
      Storage.prototype.getItem = function (name) {
        if (failure === "get" && name === key)
          throw new DOMException("Read denied", "SecurityError");
        return read.call(this, name);
      };
      Storage.prototype.setItem = function (name, value) {
        if (failure === "set" && name === key)
          throw new DOMException("Storage is full", "QuotaExceededError");
        return write.call(this, name, value);
      };
      Object.assign(window, { originalPlanner: () => JSON.parse(read.call(localStorage, key)) });
    },
    { key: storageKey, seed: previous, failure },
  );
  return errors;
}

const south = (page) =>
  page
    .locator(".playlistFestivalGrid label")
    .filter({ hasText: "Synthetic South" })
    .getByRole("checkbox");

for (const [locale, copy] of Object.entries(labels)) {
  test(`${locale}: read denial keeps the tab usable and permits a partial backup, not reset`, async ({
    page,
  }) => {
    const errors = await mockStorage(page, "get");
    await page.goto(`/${locale}/planner/`);
    await expect(page.getByText(copy.warning, { exact: false })).toBeVisible();
    await south(page).click();
    await expect(south(page)).toBeChecked();
    await page.getByRole("button", { name: copy.clear, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: copy.reset, exact: true })).toBeDisabled();
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("link", { name: copy.backup }).click(),
    ]);
    const plan = JSON.parse(await readFile(await download.path(), "utf8"));
    expect(plan.playlistFestivals).toEqual(["synthetic-south"]);
    expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
    expect(errors).toEqual([]);
  });
}

test("quota failure preserves the last saved plan and makes in-memory changes explicit", async ({
  page,
}) => {
  const errors = await mockStorage(page, "set");
  await page.goto("/en/planner/");
  await south(page).click();
  await expect(south(page)).toBeChecked();
  await expect(page.getByText("Changes could not be saved", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
  await page.reload();
  await expect(page.getByRole("button", { name: labels.en.clear, exact: true })).toBeEnabled();
  await expect(south(page)).not.toBeChecked();
  expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
  expect(errors).toEqual([]);
});

test("discovery and festival detail render when planner reads are denied", async ({ page }) => {
  const errors = await mockStorage(page, "get");
  await page.goto("/en/");
  const festival = page.getByRole("link").filter({
    has: page.getByRole("heading", { name: "Synthetic Fest", exact: true }),
  });
  await expect(festival).toBeVisible();
  await festival.click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Synthetic Fest", exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

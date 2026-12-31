import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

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

// "set": the quota is used up. "get": the plan is unreadable. "blocked": the browser refuses all access.
async function mockStorage(page, failure, seed = previous) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/auth/me*", (route) => route.fulfill({ status: 401, json: {} }));
  await page.addInitScript(
    ({ key, seed, failure }) => {
      const store = window.localStorage;
      const read = Storage.prototype.getItem;
      const write = Storage.prototype.setItem;
      if (read.call(store, key) === null) write.call(store, key, JSON.stringify(seed));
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
      if (failure === "blocked")
        Object.defineProperty(window, "localStorage", {
          get() {
            throw new DOMException("Access denied", "SecurityError");
          },
        });
      Object.assign(window, {
        originalPlanner: () => JSON.parse(read.call(store, key)),
        freeStorage: () => (failure = undefined),
      });
    },
    { key: storageKey, seed, failure },
  );
  return errors;
}

const south = (page) =>
  page
    .locator(".playlistFestivalGrid label")
    .filter({ hasText: "Synthetic South" })
    .getByRole("checkbox");

/** Opens another planner page without loading a document, which would drop changes that only this tab keeps. */
async function openView(page, path) {
  await page.waitForFunction(() => Object.keys(document.querySelector("title")).length > 0);
  await page.locator(`.plannerHeading a[href="${path}"]`).click();
  // The development server compiles a route at its first request.
  await expect(page).toHaveURL(new RegExp(`${path}$`), { timeout: 30_000 });
}

for (const [locale, copy] of Object.entries(labels)) {
  test(`${locale}: read denial keeps the tab usable and permits a partial backup, not reset`, async ({
    page,
  }) => {
    const errors = await mockStorage(page, "get");
    await chooseLanguage(page, locale);
    await page.goto("/planner/");
    await expect(page.getByText(copy.warning, { exact: false })).toBeVisible();
    await openView(page, "/planner/playlist/");
    await south(page).click();
    await expect(south(page)).toBeChecked();
    await openView(page, "/planner/");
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
  await page.goto("/planner/playlist/");
  const all = page.getByRole("button", { name: "All", exact: true });
  await all.click();
  await south(page).click();
  await expect(south(page)).toBeChecked();
  await expect(page.getByText("Changes could not be saved", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
  await page.reload();
  await all.click();
  await expect(south(page)).not.toBeChecked();
  expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
  expect(errors).toEqual([]);
});

test("discovery and festival detail render when planner reads are denied", async ({ page }) => {
  const errors = await mockStorage(page, "get");
  await page.goto("/");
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

const unsavedCopy = {
  en: {
    tabOnly: "★ Only in this tab",
    unsaved: "Changes could not be saved",
    budgets: "Trip budgets",
    edition: "Festival edition",
    save: "Save estimate",
    remove: "Remove estimate",
  },
  de: {
    tabOnly: "★ Nur in diesem Tab",
    unsaved: "Änderungen konnten nicht gespeichert werden",
    budgets: "Reisebudgets",
    edition: "Festival-Ausgabe",
    save: "Schätzung speichern",
    remove: "Schätzung entfernen",
  },
  ru: {
    tabOnly: "★ Только в этой вкладке",
    unsaved: "Не удалось сохранить изменения",
    budgets: "Бюджеты поездок",
    edition: "Выпуск фестиваля",
    save: "Сохранить оценку",
    remove: "Удалить оценку",
  },
};

const budgetForm = (page, copy) => {
  const section = page.getByRole("region", { name: copy.budgets });
  return {
    edition: section.getByLabel(copy.edition),
    save: section.getByRole("button", { name: copy.save, exact: true }),
    remove: section.getByRole("button", { name: copy.remove, exact: true }),
    estimates: section.locator(".tripBudgetComparison li"),
    // The output with the total has the implicit role status as well.
    status: section.locator('p[role="status"]'),
    alert: section.getByRole("alert"),
  };
};

for (const [locale, copy] of Object.entries(unsavedCopy))
  for (const [failure, name] of [
    ["set", "a full storage"],
    ["blocked", "a blocked storage"],
  ])
    test(`${locale}: ${name} is not reported as saved and the tab keeps the change`, async ({
      page,
    }) => {
      const errors = await mockStorage(page, failure);
      for (const [path, area] of [
        ["artists/sample-artist", ".artistToolbar"],
        ["festivals/synthetic-south", ".pageActions"],
      ]) {
        await chooseLanguage(page, locale);
        await page.goto(`/${path}/`);
        const actions = page.locator(area);
        const favorite = actions.locator(".favoriteButton");
        // The controls accept input once the page has tried to read the stored plan.
        await expect(actions.locator(":disabled")).toHaveCount(0);
        await favorite.click();
        await expect(favorite).toHaveText(copy.tabOnly);
        await expect(favorite).toHaveAttribute("aria-pressed", "true");
        await expect(actions.getByText(copy.unsaved)).toHaveRole("status");
      }

      await page.locator('.festivalLinks a[href*="planner"]').click();
      await expect(
        page.locator(".planList").getByRole("link", { name: "Synthetic South", exact: true }),
      ).toBeVisible();
      await openView(page, "/planner/budget/");
      const budget = budgetForm(page, copy);
      await budget.edition.selectOption("synthetic-south:2027");
      await budget.save.click();
      await expect(budget.status).toContainText(copy.unsaved);
      await expect(budget.estimates).toContainText("Synthetic South 2027");
      await budget.remove.click();
      await expect(budget.estimates).toHaveCount(0);
      await expect(budget.status).toContainText(copy.unsaved);
      expect(await page.evaluate(() => window.originalPlanner())).toEqual(previous);
      expect(errors).toEqual([]);
    });

test("the messages disappear after a later successful write", async ({ page }) => {
  await mockStorage(page, "set");
  await page.goto("/festivals/synthetic-fest/2027/");
  const actions = page.locator(".pageActions");
  const attendance = actions.getByRole("combobox");
  const unsaved = actions.getByRole("status").filter({ hasText: unsavedCopy.en.unsaved });
  await attendance.selectOption("going");
  await expect(unsaved).toBeVisible();
  // This festival was stored earlier. Another failed change must not question it.
  await expect(actions.locator(".favoriteButton")).toHaveText("★ Saved");
  await page.evaluate(() => window.freeStorage());
  await attendance.selectOption("maybe");
  await expect(unsaved).toHaveCount(0);

  await page.goto("/planner/budget/");
  const budget = budgetForm(page, unsavedCopy.en);
  const warning = page.locator(".plannerHeading").getByRole("status");
  await budget.edition.selectOption("synthetic-fest:2027");
  await budget.save.click();
  await expect(budget.status).toContainText(unsavedCopy.en.unsaved);
  await expect(warning).toContainText(unsavedCopy.en.unsaved);
  await page.evaluate(() => window.freeStorage());
  await openView(page, "/planner/");
  await page.locator(".planList select").selectOption("going");
  await expect(warning).toBeEmpty();
  const stored = await page.evaluate(() => window.originalPlanner());
  expect(stored.attendance).toEqual({ "synthetic-fest": "going" });
  expect(Object.keys(stored.tripBudgets)).toEqual(["synthetic-fest:2027"]);
  await openView(page, "/planner/budget/");
  await budget.edition.selectOption("synthetic-fest:2027");
  await budget.save.click();
  await expect(budget.status).toHaveText("Estimate saved.");
});

test("the budget limit keeps its own message while the storage is full", async ({ page }) => {
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 };
  const tripBudgets = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`old-festival-${index}:2027`, estimate]),
  );
  await mockStorage(page, "set", { ...previous, tripBudgets });
  await page.goto("/planner/budget/");
  const budget = budgetForm(page, unsavedCopy.en);
  await budget.edition.selectOption("synthetic-fest:2027");
  await budget.save.click();
  await expect(budget.alert).toHaveText("Remove a saved estimate before adding another.");
  await expect(budget.status).toHaveCount(0);
  await expect(budget.estimates).toHaveCount(100);
});

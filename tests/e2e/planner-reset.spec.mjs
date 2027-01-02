import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const key = "festival-radar-planner-v1";
const saved = {
  favoriteFestivals: ["synthetic-fest"],
  favoriteArtists: ["sample-artist"],
  attendance: { "synthetic-fest": "going" },
  playlistFestivals: ["synthetic-fest"],
  savedFilters: {
    query: "saved-query",
    country: "DE",
    month: "06",
    announcedOnly: true,
    ticketsOnly: true,
    genre: "metal",
    origin: "prague",
    maxDistance: "500",
    dateFrom: "2027-06-01",
    dateTo: "2027-06-30",
    weekendOnly: true,
    maxDays: "4",
    sort: "distance",
  },
};
const empty = {
  favoriteFestivals: [],
  favoriteArtists: [],
  attendance: {},
  playlistFestivals: [],
  playlistExcludedArtists: [],
  savedFilters: {
    query: "",
    country: "all",
    month: "all",
    announcedOnly: false,
    ticketsOnly: false,
    genre: "all",
    origin: "berlin",
    maxDistance: "all",
    dateFrom: "",
    dateTo: "",
    weekendOnly: false,
    maxDays: "all",
    sort: "date",
  },
};
const copy = {
  en: {
    clear: "Clear local data",
    title: "Reset this browser's plan?",
    cancel: "Cancel",
    reset: "Reset local plan",
    backup: "Download plan backup (.json)",
    undo: "Undo local reset",
    sync: "Sync now",
  },
  de: {
    clear: "Lokale Daten löschen",
    title: "Plan in diesem Browser zurücksetzen?",
    cancel: "Abbrechen",
    reset: "Lokalen Plan zurücksetzen",
    backup: "Plansicherung herunterladen (.json)",
    undo: "Lokales Zurücksetzen rückgängig machen",
    sync: "Jetzt synchronisieren",
  },
  ru: {
    clear: "Удалить локальные данные",
    title: "Сбросить план в этом браузере?",
    cancel: "Отмена",
    reset: "Сбросить локальный план",
    backup: "Скачать резервную копию плана (.json)",
    undo: "Отменить локальный сброс",
    sync: "Синхронизировать",
  },
};

async function setup(page, signedIn) {
  let writes = 0;
  await page.addInitScript(
    ({ key, saved }) => {
      if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(saved));
      localStorage.setItem("synthetic-unrelated-preference", "keep");
    },
    { key, saved },
  );
  await page.route("**/api/auth/me*", (route) =>
    route.fulfill({
      status: signedIn ? 200 : 401,
      json: signedIn
        ? { user: { id: "synthetic-user", email: "planner@example.test" } }
        : { error: "unauthorized" },
    }),
  );
  await page.route("**/api/sync/*", (route) => {
    if (route.request().method() !== "GET") writes++;
    return route.fulfill({ json: { document: null } });
  });
  await page.route("**/api/spotify/status*", (route) =>
    route.fulfill({ json: { connection: null } }),
  );
  return () => writes;
}
const state = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);

for (const locale of ["en", "de", "ru"]) {
  for (const signedIn of [false, true]) {
    test(
      `${locale}` +
        ": reset is confirmed, cancellable and recoverable (" +
        `${signedIn ? "signed in" : "signed out"}` +
        ")",
      async ({ page }) => {
        const writes = await setup(page, signedIn);
        const t = copy[locale];
        await chooseLanguage(page, locale);
        await page.goto("/planner/");
        const clear = page.getByRole("button", { name: t.clear, exact: true });
        await expect(clear).toBeEnabled();
        await clear.click();
        const dialog = page.getByRole("dialog", { name: t.title });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("button", { name: t.cancel, exact: true })).toBeFocused();
        expect(await state(page)).toEqual(saved);
        const data = await dialog.getByRole("link", { name: t.backup }).getAttribute("href");
        expect(JSON.parse(decodeURIComponent(data.split(",").slice(1).join(",")))).toEqual(saved);
        await dialog.getByRole("button", { name: t.cancel, exact: true }).click();
        await expect(dialog).not.toBeVisible();
        await expect(clear).toBeFocused();
        expect(await state(page)).toEqual(saved);
        await clear.click();
        await page.keyboard.press("Escape");
        await expect(dialog).not.toBeVisible();
        await expect(clear).toBeFocused();
        expect(await state(page)).toEqual(saved);
        await clear.click();
        await dialog.getByRole("button", { name: t.reset, exact: true }).click();
        await expect(dialog).not.toBeVisible();
        await expect.poll(() => state(page)).toEqual(empty);
        await page.getByRole("button", { name: t.undo }).click();
        await expect.poll(() => state(page)).toEqual({ ...saved, playlistExcludedArtists: [] });
        await page.reload();
        await expect(clear).toBeEnabled();
        await expect.poll(() => state(page)).toEqual({ ...saved, playlistExcludedArtists: [] });
        expect(writes()).toBe(0);
        expect(
          await page.evaluate(() => localStorage.getItem("synthetic-unrelated-preference")),
        ).toBe("keep");
      },
    );
  }
}

test("local reset waits for explicit account synchronization to finish", async ({ page }) => {
  await setup(page, true);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/sync/*", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.fulfill({ json: { document: null } });
    await pending;
    const { payload } = request.postDataJSON();
    return route.fulfill({
      json: {
        document: {
          id: "synthetic-document",
          payload,
          revision: 1,
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
    });
  });
  await page.goto("/planner/");
  const clear = page.getByRole("button", { name: copy.en.clear, exact: true });
  await page.getByRole("button", { name: copy.en.sync, exact: true }).click();
  await expect(clear).toBeDisabled();
  expect(await state(page)).toEqual(saved);
  release();
  await expect(clear).toBeEnabled();
  expect(await state(page)).toEqual(saved);
});

test("undo merges the backup without removing selections made after reset", async ({
  context,
  page,
}) => {
  await setup(page, false);
  await page.goto("/planner/");
  await page.getByRole("button", { name: copy.en.clear, exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: copy.en.reset, exact: true }).click();
  await expect.poll(() => state(page)).toEqual(empty);
  // The undo button is gone once this tab opens another page.
  const builder = await context.newPage();
  await builder.goto("/planner/playlist/");
  const south = builder
    .locator(".playlistFestivalGrid label")
    .filter({ hasText: "Synthetic South" })
    .getByRole("checkbox");
  await south.click();
  await expect(south).toBeChecked();
  await page.getByRole("button", { name: copy.en.undo }).click();
  await expect
    .poll(async () => (await state(page)).playlistFestivals.slice().sort())
    .toEqual(["synthetic-fest", "synthetic-south"]);
});

test("backup, reset and undo include edition running orders without writing the account", async ({
  page,
}) => {
  const writes = await setup(page, true);
  const current = "festival-radar-timetable-v1:synthetic-fest:2027";
  const archive = "festival-radar-timetable-v1:synthetic-fest:2026";
  const unrelated = "festival-radar-timetable-v1:settings";
  await page.goto("/planner/");
  await page.evaluate(
    ({ current, archive, unrelated }) => {
      localStorage.setItem(current, '["show-1"]');
      localStorage.setItem(archive, '["archived-show"]');
      localStorage.setItem(unrelated, "keep");
    },
    { current, archive, unrelated },
  );
  await page.getByRole("button", { name: copy.en.clear, exact: true }).click();
  const dialog = page.getByRole("dialog");
  const otherTab = await page.context().newPage();
  await otherTab.goto("/planner/");
  const saveOrder = (picks) =>
    otherTab.evaluate(
      ([key, picks]) => localStorage.setItem(key, JSON.stringify(picks)),
      [current, picks],
    );
  const backupLink = dialog.getByRole("link", { name: copy.en.backup });
  async function downloadOrders() {
    const [download] = await Promise.all([page.waitForEvent("download"), backupLink.click()]);
    return JSON.parse(await readFile(await download.path(), "utf8")).runningOrders;
  }

  await saveOrder(["show-1", "show-2"]);
  expect(await downloadOrders()).toEqual({
    [current]: ["show-1", "show-2"],
    [archive]: ["archived-show"],
  });
  await saveOrder(["show-3"]);
  const reset = dialog.getByRole("button", { name: copy.en.reset, exact: true });
  await reset.click();
  await expect(dialog.getByRole("alert")).toContainText("Running orders changed");
  expect(await state(page)).toEqual(saved);
  expect(await otherTab.evaluate((key) => localStorage.getItem(key), current)).toBe('["show-3"]');

  expect(await downloadOrders()).toEqual({
    [current]: ["show-3"],
    [archive]: ["archived-show"],
  });
  await reset.click();
  await expect(dialog).not.toBeVisible();
  expect(
    await page.evaluate(
      (keys) => keys.map((key) => localStorage.getItem(key)),
      [current, archive, unrelated],
    ),
  ).toEqual([null, null, "keep"]);
  await page.evaluate((key) => localStorage.setItem(key, '["new-show"]'), current);
  const undo = page.getByRole("button", { name: copy.en.undo });
  await undo.click();
  await expect(undo).toHaveCount(0);
  expect(
    await page.evaluate(
      (keys) => keys.map((key) => localStorage.getItem(key)),
      [current, archive, unrelated],
    ),
  ).toEqual(['["new-show","show-3"]', '["archived-show"]', "keep"]);
  expect(writes()).toBe(0);
});

test("failed planner persistence keeps the local plan and running orders", async ({ page }) => {
  const writes = await setup(page, true);
  const runningOrder = "festival-radar-timetable-v1:synthetic-fest:2027";
  await page.goto("/planner/");
  const clear = page.getByRole("button", { name: copy.en.clear, exact: true });
  await expect(clear).toBeEnabled();
  await page.evaluate((key) => localStorage.setItem(key, '["show-1"]'), runningOrder);
  await clear.click();
  const dialog = page.getByRole("dialog");
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (this === localStorage) throw new DOMException("Write denied", "QuotaExceededError");
      return setItem.call(this, name, value);
    };
  });
  await dialog.getByRole("button", { name: copy.en.reset, exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Browser storage could not be updated.");
  expect(await state(page)).toEqual(saved);
  expect(await page.evaluate((key) => localStorage.getItem(key), runningOrder)).toBe('["show-1"]');
  await expect(page.getByRole("button", { name: copy.en.undo })).toHaveCount(0);
  expect(writes()).toBe(0);
});

test("a failed running-order removal rolls back the entire reset", async ({ page }) => {
  const writes = await setup(page, false);
  const first = "festival-radar-timetable-v1:synthetic-fest:2026";
  const second = "festival-radar-timetable-v1:synthetic-fest:2027";
  await page.goto("/planner/");
  const clear = page.getByRole("button", { name: copy.en.clear, exact: true });
  await expect(clear).toBeEnabled();
  await page.evaluate(
    ({ first, second }) => {
      localStorage.setItem(first, ' [ "show-1" ] ');
      localStorage.setItem(second, '["show-2"]');
    },
    { first, second },
  );
  await clear.click();
  const dialog = page.getByRole("dialog");
  await page.evaluate((key) => {
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (name) {
      if (this === localStorage && name === key)
        throw new DOMException("Removal denied", "SecurityError");
      return removeItem.call(this, name);
    };
  }, second);
  await dialog.getByRole("button", { name: copy.en.reset, exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Browser storage could not be updated.");
  expect(await state(page)).toEqual(saved);
  expect(
    await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), [first, second]),
  ).toEqual([' [ "show-1" ] ', '["show-2"]']);
  await expect(page.getByRole("button", { name: copy.en.undo })).toHaveCount(0);
  expect(writes()).toBe(0);
});

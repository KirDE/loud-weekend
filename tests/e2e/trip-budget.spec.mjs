import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const labels = {
  en: {
    title: "Trip budgets",
    select: "Festival edition",
    fields: [
      "Ticket per person",
      "Travel for the group",
      "Lodging per night",
      "Food per person per day",
      "Days",
    ],
    save: "Save estimate",
    compare: "Compare saved estimates",
    download: "Download estimates (.json)",
  },
  de: {
    title: "Reisebudgets",
    select: "Festival-Ausgabe",
    fields: [
      "Ticket pro Person",
      "Anreise für die Gruppe",
      "Unterkunft pro Nacht",
      "Verpflegung pro Person und Tag",
      "Tage",
    ],
    save: "Schätzung speichern",
    compare: "Gespeicherte Schätzungen vergleichen",
    download: "Schätzungen herunterladen (.json)",
  },
  ru: {
    title: "Бюджеты поездок",
    select: "Выпуск фестиваля",
    fields: [
      "Билет на человека",
      "Дорога на группу",
      "Жильё за ночь",
      "Питание на человека в день",
      "Дней",
    ],
    save: "Сохранить оценку",
    compare: "Сравнить сохранённые оценки",
    download: "Скачать оценки (.json)",
  },
};

for (const [lang, t] of Object.entries(labels))
  test(`${lang}: mobile estimates calculate, persist and export without sync`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    let writes = 0;
    await page.route("**/api/sync/**", (route) => {
      if (route.request().method() !== "GET") writes++;
      return route.fulfill({ json: { document: null } });
    });
    await chooseLanguage(page, lang);
    await page.goto("/planner/budget/");
    const section = page.getByRole("region", { name: t.title });
    const select = section.getByLabel(t.select);
    await select.selectOption("synthetic-fest:2027");
    await expect(section.getByLabel(t.fields[0], { exact: true })).toBeEmpty();
    for (const [index, value] of ["250", "100", "120", "35,00", "4"].entries()) {
      await section.getByLabel(t.fields[index], { exact: true }).fill(value);
    }
    await expect(section.locator("output")).toContainText("610");
    await section.getByRole("button", { name: t.save }).click();
    await expect(section.getByRole("heading", { name: t.compare })).toBeVisible();
    await expect(section.locator("li", { hasText: "Synthetic Fest 2027" })).toContainText("610");
    const href = await section.getByRole("link", { name: t.download }).getAttribute("href");
    const json = JSON.parse(decodeURIComponent(href.split(",")[1]));
    expect(json.tripBudgets["synthetic-fest:2027"].food).toBe(3500);
    await page.reload();
    await select.selectOption("synthetic-fest:2027");
    await expect(section.locator("output")).toContainText("610");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    expect(writes).toBe(0);
  });

test("explicit sync restores an estimate on another device; sharing sends only a plan id", async ({
  page,
  context,
}) => {
  const key = "synthetic-fest:2027";
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 };
  const documents = {};
  const kinds = {
    favorites: "FAVORITES",
    collections: "COLLECTIONS",
    "saved-filters": "SAVED_FILTERS",
    plans: "FESTIVAL_PLANS",
    "season-attendance": "SEASON_ATTENDANCE",
    budgets: "TRIP_BUDGETS",
  };
  const writes = [];
  await page.addInitScript(
    ({ key, estimate }) => {
      localStorage.setItem(
        "festival-radar-planner-v1",
        JSON.stringify({ tripBudgets: { [key]: estimate } }),
      );
    },
    { key, estimate },
  );
  await context.route("**/api/auth/me", (route) =>
    route.fulfill({
      json: { user: { id: "fixture", email: "fixture@example.test" } },
    }),
  );
  await context.route("**/api/sync/**", async (route) => {
    const kind = new URL(route.request().url()).pathname.split("/").filter(Boolean).at(-1);
    if (route.request().method() === "PUT") {
      const { payload, revision } = route.request().postDataJSON();
      documents[kind] = {
        id: kind,
        kind: kinds[kind],
        userId: "fixture",
        payload,
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      };
      writes.push(kind);
    }
    await route.fulfill({ json: { document: documents[kind] ?? null } });
  });
  await context.route("**/api/share", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { share: null } });
    expect(route.request().postDataJSON()).toEqual({
      documentId: "plans",
      expiresAt: null,
      consent: "festival-attendance-v2",
    });
    await route.fulfill({
      status: 201,
      json: {
        share: { slug: "plan1-fixturefixturefixture123", expiresAt: "2030-01-01T00:00:00.000Z" },
      },
    });
  });
  await page.goto("/planner/");
  await page.getByRole("checkbox", { name: "I agree to share my festival attendance." }).check();
  await page.getByRole("button", { name: "Create public plan link" }).click();
  await expect(page.getByRole("button", { name: "Copy link" })).toBeVisible();
  expect(writes).toEqual(["plans"]);
  expect(documents.plans.payload).toEqual({ attendance: {} });
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await expect.poll(() => documents.budgets?.payload).toEqual({ [key]: estimate });

  const other = await context.newPage();
  // The browser context shares origin storage; clear it before simulating a blank device.
  await other.goto("/planner/");
  await other.evaluate(() => localStorage.removeItem("festival-radar-planner-v1"));
  await other.reload();
  await other.getByRole("button", { name: "Use account data on this device" }).click();
  await expect(other.getByText("Everything is synchronized.")).toBeVisible();
  await other.goto("/planner/budget/");
  await expect(other.getByRole("region", { name: "Trip budgets" }).locator("li")).toContainText(
    "250",
  );
  expect(writes.filter((kind) => kind === "budgets")).toHaveLength(1);
});

test("accepting an unrelated remote revision never drops unsynced estimates", async ({ page }) => {
  const key = "synthetic-fest:2027";
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 72500 };
  const favoriteDoc = {
    id: "favorites",
    kind: "FAVORITES",
    userId: "fixture",
    revision: 2,
    updatedAt: "2026-11-22T00:00:00.000Z",
    payload: { favoriteFestivals: ["synthetic-west"], favoriteArtists: [] },
  };
  let conflicting = false;
  await page.addInitScript(
    ({ key, estimate }) => {
      if (!localStorage.getItem("festival-radar-planner-v1"))
        localStorage.setItem(
          "festival-radar-planner-v1",
          JSON.stringify({ tripBudgets: { [key]: estimate } }),
        );
    },
    { key, estimate },
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({ json: { user: { id: "fixture", email: "fixture@example.test" } } }),
  );
  await page.route("**/api/sync/**", async (route) => {
    const request = route.request();
    if (request.method() === "PUT") {
      expect(request.url()).toMatch(/\/favorites$/);
      conflicting = true;
      return route.fulfill({ status: 409, json: { error: "conflict" } });
    }
    const favorite = request.url().endsWith("/favorites");
    await route.fulfill({ json: { document: favorite && conflicting ? favoriteDoc : null } });
  });
  await page.goto("/planner/");
  await page.getByRole("button", { name: "Sync now", exact: true }).click();
  await page.getByRole("button", { name: "Use other device" }).click();
  await expect(page.getByText("Conflict resolved.", { exact: false })).toBeVisible();
  await page.goto("/planner/budget/");
  await expect(page.getByRole("region", { name: "Trip budgets" }).locator("li")).toContainText(
    "725",
  );
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("festival-radar-planner-v1")),
  );
  expect(saved.favoriteFestivals).toEqual(["synthetic-west"]);
  expect(saved.tripBudgets).toEqual({ [key]: estimate });
});

test("undo refuses an over-limit merge, keeps the backup and can succeed after removal", async ({
  context,
  page,
}) => {
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 };
  const archived = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`old-festival-${index}:2027`, estimate]),
  );
  await page.addInitScript((tripBudgets) => {
    if (!localStorage.getItem("festival-radar-planner-v1"))
      localStorage.setItem("festival-radar-planner-v1", JSON.stringify({ tripBudgets }));
  }, archived);
  await page.goto("/planner/");
  await page.getByRole("button", { name: "Clear local data" }).click();
  await page.getByRole("button", { name: "Reset local plan", exact: true }).click();
  // The undo button is gone once this tab opens another page.
  const budgets = await context.newPage();
  await budgets.goto("/planner/budget/");
  const budget = budgets.getByRole("region", { name: "Trip budgets" });
  await budget.getByLabel("Festival edition").selectOption("synthetic-fest:2027");
  await budget.getByLabel("Ticket per person", { exact: true }).fill("275");
  await budget.getByRole("button", { name: "Save estimate" }).click();
  const undo = page.getByRole("button", { name: "Undo local reset" });
  await undo.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Undo would exceed a plan limit" }),
  ).toBeVisible();
  const backup = await page
    .getByRole("link", { name: "Download plan backup (.json)" })
    .getAttribute("href");
  expect(JSON.parse(decodeURIComponent(backup.split(",")[1])).tripBudgets).toEqual(archived);
  await expect(budget.locator("li")).toContainText("275");

  await budget.getByRole("button", { name: "Remove estimate" }).click();
  await undo.click();
  await expect(budget.locator("li")).toHaveCount(100);
  await budgets.reload();
  await expect(budget.locator("li")).toHaveCount(100);
});

test("a saved non-EUR currency remains selected through the next edit", async ({ page }) => {
  await page.goto("/planner/budget/");
  const budget = page.getByRole("region", { name: "Trip budgets" });
  await budget.getByLabel("Festival edition").selectOption("synthetic-fest:2027");
  const currency = budget.getByRole("combobox", { name: /^Currency/ });
  await currency.selectOption("GBP");
  await budget.getByLabel("Ticket per person", { exact: true }).fill("25");
  await budget.getByRole("button", { name: "Save estimate" }).click();
  await expect(currency).toHaveValue("GBP");
  await budget.getByLabel("Travel for the group", { exact: true }).fill("10");
  await budget.getByRole("button", { name: "Save estimate" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("festival-radar-planner-v1")).tripBudgets[
            "synthetic-fest:2027"
          ],
      ),
    )
    .toMatchObject({ currency: "GBP", ticket: 2500, travel: 1000 });
});

test("an estimate remains editable and removable after its edition leaves the current catalogue", async ({
  page,
}) => {
  const oldKey = "synthetic-fest:2026";
  await page.addInitScript((key) => {
    if (!localStorage.getItem("festival-radar-planner-v1"))
      localStorage.setItem(
        "festival-radar-planner-v1",
        JSON.stringify({
          tripBudgets: { [key]: { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 } },
        }),
      );
  }, oldKey);
  await page.goto("/planner/budget/");
  const budget = page.getByRole("region", { name: "Trip budgets" });
  await budget.getByLabel("Festival edition").selectOption(oldKey);
  await expect(budget.getByLabel("Ticket per person", { exact: true })).toHaveValue("250.00");
  await budget.getByRole("button", { name: "Remove estimate" }).click();
  await expect(budget.getByRole("option", { name: oldKey })).toHaveCount(0);
  await page.reload();
  await expect(budget.getByRole("option", { name: oldKey })).toHaveCount(0);
});

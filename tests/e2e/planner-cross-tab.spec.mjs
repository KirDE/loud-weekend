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

test("rapid writes on different tabs preserve both attendance and favorite edits", async ({
  context,
  page,
}) => {
  const other = await openTabs(context, page);
  await other.goto("/en/planner/artists/");
  const remove = other.getByRole("button", { name: /remove/i }).first();
  await expect(remove).toBeVisible();
  await Promise.all([attendance(page).selectOption("not-going"), remove.click()]);
  await expect
    .poll(async () => (await snapshot(page)).attendance["synthetic-fest"])
    .toBe("not-going");
  await expect.poll(async () => (await snapshot(page)).favoriteArtists).toEqual([]);
  for (const tab of [page, other]) {
    await tab.goto("/en/planner/");
    await expect(attendance(tab)).toHaveValue("not-going");
    expect((await snapshot(tab)).favoriteArtists).toEqual([]);
  }
});

test("an unsaved edit is rebased after storage recovers", async ({ context, page }) => {
  const other = await openTabs(context, page);
  await page.evaluate((key) => {
    const setItem = Storage.prototype.setItem;
    window.rejectPlanWrite = true;
    Storage.prototype.setItem = function (name, value) {
      if (window.rejectPlanWrite && name === key)
        throw new DOMException("Test quota", "QuotaExceededError");
      return setItem.call(this, name, value);
    };
  }, key);
  await attendance(page).selectOption("going");
  await expect(attendance(page)).toHaveValue("going");
  await expect(page.getByText(/changes could not be saved/i).first()).toBeVisible();
  expect((await snapshot(page)).attendance?.["synthetic-fest"]).toBeUndefined();

  await other.goto("/en/planner/artists/");
  await other
    .getByRole("button", { name: /remove/i })
    .first()
    .click();
  await expect.poll(async () => (await snapshot(other)).favoriteArtists).toEqual([]);

  await page.evaluate(() => (window.rejectPlanWrite = false));
  await attendance(page).selectOption("maybe");
  await expect.poll(async () => (await snapshot(page)).attendance["synthetic-fest"]).toBe("maybe");
  expect((await snapshot(page)).favoriteArtists).toEqual([]);
});

test("the last explicit change wins for the same attendance entry", async ({ context, page }) => {
  const other = await openTabs(context, page);
  await other.evaluate(() => (window.deferPlannerStorageEvent = true));
  await attendance(page).selectOption("going");
  await expect.poll(async () => (await snapshot(page)).attendance["synthetic-fest"]).toBe("going");
  await attendance(other).selectOption("not-going");
  await expect(attendance(page)).toHaveValue("not-going");
  expect((await snapshot(other)).attendance["synthetic-fest"]).toBe("not-going");
});

test("editing a saved discovery query keeps the caret while a lock is queued", async ({ page }) => {
  await page.goto("/en/");
  await expect(page.locator(".discoverySearch")).toHaveAttribute("data-ready", "true");
  const search = page.locator(".discoverySearch input");
  await search.fill("Synthetc Fest");
  await expect.poll(async () => (await snapshot(page)).savedFilters.query).toBe("Synthetc Fest");

  await page.evaluate((key) => {
    window.pendingPlannerLock = navigator.locks.request(
      key,
      () =>
        new Promise((release) => {
          window.releasePlannerLock = release;
        }),
    );
  }, key);
  await expect.poll(() => page.evaluate(() => typeof window.releasePlannerLock)).toBe("function");
  try {
    await search.evaluate((input) => input.setSelectionRange(7, 7));
    await page.keyboard.type("i");
    await expect(search).toHaveValue("Synthetic Fest", { timeout: 1000 });
    expect(await search.evaluate((input) => input.selectionStart)).toBe(8);
    await page.keyboard.type("!");
    await expect(search).toHaveValue("Syntheti!c Fest");
    expect((await snapshot(page)).savedFilters.query).toBe("Synthetc Fest");
  } finally {
    await page.evaluate(() => window.releasePlannerLock());
  }
  await expect.poll(async () => (await snapshot(page)).savedFilters.query).toBe("Syntheti!c Fest");
  await expect(search).toHaveValue("Syntheti!c Fest");
  expect(await search.evaluate((input) => input.selectionStart)).toBe(9);
});

test("undo checks the budget limit after a queued tab write", async ({ context, page }) => {
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1, ticket: 25000 };
  const archived = Object.fromEntries(
    Array.from({ length: 100 }, (_, index) => [`old-festival-${index}:2027`, estimate]),
  );
  const other = await openTabs(context, page);
  await page.evaluate(
    ({ key, archived }) => {
      localStorage.setItem(key, JSON.stringify({ tripBudgets: archived }));
    },
    { key, archived },
  );
  await page.reload();
  await page.getByRole("button", { name: "Clear local data" }).click();
  await page.getByRole("button", { name: "Reset local plan", exact: true }).click();
  const undo = page.getByRole("button", { name: "Undo local reset" });
  await expect(undo).toBeVisible();
  await page.evaluate(() => (window.deferPlannerStorageEvent = true));
  await other.evaluate(
    ({ key, estimate }) => {
      window.pendingBudgetWrite = navigator.locks.request(key, async () => {
        await new Promise((release) => (window.commitBudgetWrite = release));
        localStorage.setItem(
          key,
          JSON.stringify({ tripBudgets: { "synthetic-fest:2027": estimate } }),
        );
      });
    },
    { key, estimate },
  );
  await expect.poll(() => other.evaluate(() => typeof window.commitBudgetWrite)).toBe("function");
  try {
    await undo.click();
  } finally {
    await other.evaluate(() => {
      window.commitBudgetWrite();
      return window.pendingBudgetWrite;
    });
  }
  await expect(
    page.getByRole("alert").filter({ hasText: "Undo would exceed a plan limit" }),
  ).toBeVisible();
  const backup = await page
    .getByRole("link", { name: "Download plan backup (.json)" })
    .getAttribute("href");
  expect(JSON.parse(decodeURIComponent(backup.split(",")[1])).tripBudgets).toEqual(archived);
  expect((await snapshot(page)).tripBudgets).toEqual({ "synthetic-fest:2027": estimate });
  await other.evaluate(
    (key) =>
      navigator.locks.request(key, () => {
        localStorage.setItem(key, "{}");
      }),
    key,
  );
  await undo.click();
  await expect(undo).toHaveCount(0);
  expect((await snapshot(page)).tripBudgets).toEqual(archived);
});

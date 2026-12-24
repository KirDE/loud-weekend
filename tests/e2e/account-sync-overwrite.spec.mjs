import { randomUUID } from "node:crypto";
import { expect, test as base } from "@playwright/test";

const key = "festival-radar-planner-v1";
const fest = "synthetic-fest";
const alpine = "synthetic-alpine";

/** An account whose other device reads and writes through the public API. */
async function createAccount(playwright, baseURL) {
  const headers = { origin: new URL(baseURL).origin };
  const request = await playwright.request.newContext({ baseURL, extraHTTPHeaders: headers });
  const credentials = {
    email: `sync-overwrite-${randomUUID()}@example.test`,
    password: "synthetic sync test password",
  };
  expect((await request.post("/api/auth/register/", { data: credentials })).status()).toBe(201);
  const read = async (kind) => (await (await request.get(`/api/sync/${kind}/`)).json()).document;
  return {
    read,
    async write(kind, payload) {
      const response = await request.put(`/api/sync/${kind}/`, {
        data: { revision: (await read(kind))?.revision ?? 0, payload },
      });
      expect(response.ok()).toBe(true);
    },
    async openPlanner(page) {
      await page.context().clearCookies();
      const login = await page.request.post("/api/auth/login/", { headers, data: credentials });
      expect(login.ok()).toBe(true);
      await page.goto("/en/planner/");
    },
    dispose: () => request.dispose(),
  };
}

const test = base.extend({
  newAccount: async ({ playwright, baseURL }, use) => {
    const accounts = [];
    await use(async () => {
      accounts.push(await createAccount(playwright, baseURL));
      return accounts.at(-1);
    });
    await Promise.all(accounts.map((account) => account.dispose()));
  },
});

function controls(page) {
  const panel = page.locator(".accountSync");
  const button = (name) => panel.getByRole("button", { name, exact: true });
  const question = panel.getByRole("alert");
  const synchronized = panel.getByText("Everything is synchronized.", { exact: true });
  return {
    question,
    synchronized,
    pull: button("Use account data on this device"),
    keepDevice: button("Keep this device"),
    useOther: button("Use other device"),
    importPlaylists: button("Import playlists"),
    resolved: panel.getByText("Conflict resolved. Sync again to send other local changes."),
    async sync() {
      await button("Sync now").click();
      await expect(question.or(synchronized)).toBeVisible();
    },
  };
}
const saved = (page) => page.evaluate((name) => JSON.parse(localStorage.getItem(name)), key);
const seed = (page, planner) =>
  page.addInitScript(
    ([name, value]) => {
      if (!localStorage.getItem(name)) localStorage.setItem(name, value);
    },
    [key, JSON.stringify(planner)],
  );

test("Sync now on an empty device asks before replacing the account copy", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  const favorites = { favoriteFestivals: [fest], favoriteArtists: ["artist:sample-artist"] };
  const plans = { attendance: { [fest]: "going" } };
  await account.write("favorites", favorites);
  await account.write("plans", plans);

  await account.openPlanner(page);
  const panel = controls(page);
  await panel.sync();
  expect((await account.read("favorites")).payload).toEqual(favorites);
  expect((await account.read("plans")).payload).toEqual(plans);
  await expect(panel.question).toContainText("Nothing was overwritten.");
  await panel.useOther.click();
  await expect(panel.resolved).toBeVisible();

  await panel.sync();
  await expect(panel.question).toBeVisible();
  await panel.useOther.click();
  await expect(panel.resolved).toBeVisible();
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();
  expect(await saved(page)).toMatchObject({ ...favorites, ...plans });
  expect((await account.read("favorites")).payload).toEqual(favorites);
  expect((await account.read("plans")).payload).toEqual(plans);
});

test("Sync now on a stale device asks before dropping changes from another device", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await account.write("plans", { attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await panel.pull.click();
  await expect(panel.synchronized).toBeVisible();

  const newer = { attendance: { [fest]: "going", [alpine]: "maybe" } };
  await account.write("plans", newer);
  await page.reload();
  await page.locator(".planList select").selectOption("not-going");
  await panel.sync();
  expect((await account.read("plans")).payload).toEqual(newer);
  await expect(panel.question).toBeVisible();

  await panel.keepDevice.click();
  await expect(panel.resolved).toBeVisible();
  expect((await account.read("plans")).payload).toEqual({ attendance: { [fest]: "not-going" } });
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();
});

test("a device in sync sends its changes without a question until its data is cleared", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  const plans = { attendance: { [fest]: "going", [alpine]: "maybe" } };
  await seed(page, plans);
  await account.openPlanner(page);
  const panel = controls(page);
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();

  // Another device that synchronizes without changes only raises the revision.
  await account.write("plans", (await account.read("plans")).payload);
  await page.reload();
  await page.locator(".planList select").first().selectOption("");
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();
  const { attendance } = await saved(page);
  expect(Object.keys(attendance)).toHaveLength(1);
  expect((await account.read("plans")).payload).toEqual({ attendance });

  await page.getByRole("button", { name: "Clear local data", exact: true }).click();
  await page.getByRole("button", { name: "Reset local plan", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo local reset" })).toBeVisible();
  await panel.sync();
  expect((await account.read("plans")).payload).toEqual({ attendance });
  await expect(panel.question).toBeVisible();
});

test("Sync now after switching accounts asks before replacing either account copy", async ({
  page,
  newAccount,
}) => {
  const [first, second] = [await newAccount(), await newAccount()];
  const firstPlans = { attendance: { [fest]: "going" } };
  const secondPlans = { attendance: { [alpine]: "maybe" } };
  await second.write("plans", secondPlans);
  await seed(page, firstPlans);
  const panel = controls(page);
  await first.openPlanner(page);
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();

  await second.openPlanner(page);
  await panel.sync();
  expect((await second.read("plans")).payload).toEqual(secondPlans);
  await expect(panel.question).toBeVisible();
  await panel.useOther.click();
  await expect(panel.resolved).toBeVisible();
  await expect.poll(async () => (await saved(page)).attendance).toEqual(secondPlans.attendance);

  await first.openPlanner(page);
  await panel.sync();
  expect((await first.read("plans")).payload).toEqual(firstPlans);
  await expect(panel.question).toBeVisible();
});

test("an edit made while account data loads does not hide the rest of the account plan", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await account.write("plans", { attendance: { [fest]: "going", [alpine]: "maybe" } });
  await seed(page, { attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await expect(panel.pull).toBeEnabled();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/sync/plans*", async (route) => {
    started.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await panel.pull.click();
    await started.promise;
    await page.locator(".planList select").selectOption("not-going");
    await expect.poll(async () => (await saved(page)).attendance[fest]).toBe("not-going");
  } finally {
    release.resolve();
  }
  await expect(panel.synchronized).toBeVisible();
  await page.reload();
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();
  expect((await account.read("plans")).payload).toEqual({
    attendance: { [fest]: "not-going", [alpine]: "maybe" },
  });
});

test("keeping this device in an import conflict retains the other device's selection", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await seed(page, { playlistFestivals: [fest] });
  await account.openPlanner(page);
  const panel = controls(page);
  await page.route("**/api/spotify/sync*", async (route) => {
    await account.write("collections", { playlistFestivals: [alpine] });
    await route.fulfill({ status: 409, json: { error: "conflict" } });
  });
  await panel.importPlaylists.click();
  await expect(panel.question).toBeVisible();
  await panel.keepDevice.click();
  await expect(panel.resolved).toBeVisible();
  await panel.sync();
  expect((await account.read("collections")).payload.playlistFestivals.sort()).toEqual([
    alpine,
    fest,
  ]);
});

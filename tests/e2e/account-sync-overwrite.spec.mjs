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
      await page.goto("/planner/");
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
    merge: button("Merge this device into my account"),
    send: button("Sync now"),
    notStored: panel.getByText("Changes could not be saved.", { exact: false }),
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
/** Lets the plan writes of the page wait, as another tab does while it writes the plan. */
async function holdStorage(page) {
  await page.evaluate(
    (name) =>
      new Promise((held) => {
        void navigator.locks.request(name, () => {
          held();
          return new Promise((release) => (window.releaseStorage = release));
        });
      }),
    key,
  );
  return {
    /** Resolves when this number of writes waits and the page has shown their result. */
    async waiting(count) {
      const writes = async (name) => {
        const { pending } = await navigator.locks.query();
        for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame);
        return pending.filter((lock) => lock.name === name).length;
      };
      await expect.poll(() => page.evaluate(writes, key)).toBe(count);
    },
    release: () => page.evaluate(() => window.releaseStorage()),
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

test("an import keeps the selection that this device never had and sends its removals", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  const west = "synthetic-west";
  const others = ["synthetic-one", "synthetic-two"];
  await account.write("collections", {
    playlistFestivals: [alpine],
    playlistExcludedArtists: others,
  });
  await seed(page, { playlistFestivals: [fest], playlistExcludedArtists: ["sample-artist"] });
  await account.openPlanner(page);
  const panel = controls(page);
  const selection = ({ playlistFestivals, playlistExcludedArtists }) => [
    playlistFestivals.sort(),
    playlistExcludedArtists?.sort(),
  ];
  const expectImport = async (...expected) => {
    await panel.importPlaylists.click();
    // Without a Spotify connection the import stops after it has saved the selection.
    await expect(page.getByText("No valid connection to Spotify.")).toBeVisible();
    await expect(panel.question).toHaveCount(0);
    expect(selection((await account.read("collections")).payload)).toEqual(expected);
    await expect.poll(async () => selection(await saved(page))).toEqual(expected);
  };
  await expectImport([alpine, fest], ["sample-artist", ...others]);

  // A device in sync still sends its own removals, next to a festival from another device.
  await account.write("collections", { playlistFestivals: [alpine, fest, west] });
  await page.goto("/planner/playlist/");
  const festival = page.getByRole("checkbox", { name: "Synthetic Alpine" });
  await festival.click();
  await expect(festival).not.toBeChecked();
  await page.locator(".playlistArtistPicker summary").click();
  const artist = page.getByRole("checkbox", { name: "Sample Artist", exact: true });
  await artist.click();
  await expect(artist).toBeChecked();
  await page.goto("/planner/");
  await expectImport([fest, west], others);
  await page.goto("/planner/playlist/");
  await expect(page.getByRole("checkbox", { name: "Synthetic West" })).toBeChecked();
  await expect(festival).not.toBeChecked();

  await page.goto("/planner/");
  await page.getByRole("button", { name: "Clear local data", exact: true }).click();
  await page.getByRole("button", { name: "Reset local plan", exact: true }).click();
  await expect(page.getByRole("button", { name: "Undo local reset" })).toBeVisible();
  await expectImport([fest, west], others);
});

test("a merge from a device with default filters takes over the account's filters", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  const filters = { savedFilters: { query: "account", country: "DE" } };
  await account.write("saved-filters", filters);
  // The planner keeps an empty artist filter after its last artist was removed.
  await seed(page, { savedFilters: { artistSelection: [], artistMatch: "any" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await panel.merge.click();
  await expect(panel.question.or(panel.synchronized)).toBeVisible();
  expect((await account.read("saved-filters")).payload).toEqual(filters);
  await expect(panel.synchronized).toBeVisible();
  await expect
    .poll(async () => (await saved(page)).savedFilters)
    .toMatchObject(filters.savedFilters);
});

test("a merge asks which filters to keep when the device and the account have their own", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  const query = async () => (await account.read("saved-filters")).payload.savedFilters.query;
  await account.write("saved-filters", { savedFilters: { query: "account" } });
  await account.write("plans", { attendance: { [alpine]: "maybe" } });
  await seed(page, { savedFilters: { query: "device" }, attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await panel.merge.click();
  await expect(panel.question.or(panel.synchronized)).toBeVisible();
  expect(await query()).toBe("account");
  await expect(panel.question).toBeVisible();
  // Everything that can be joined is merged before the question.
  const attendance = { [fest]: "going", [alpine]: "maybe" };
  expect((await account.read("plans")).payload).toEqual({ attendance });
  await panel.keepDevice.click();
  await expect(panel.resolved).toBeVisible();
  expect(await query()).toBe("device");

  // A device in sync sends its newer filters without a question.
  const edited = await saved(page);
  expect(edited.attendance).toEqual(attendance);
  edited.savedFilters.query = "edited";
  await page.evaluate(
    ([name, value]) => localStorage.setItem(name, value),
    [key, JSON.stringify(edited)],
  );
  await page.reload();
  await panel.merge.click();
  await expect(panel.question.or(panel.synchronized)).toBeVisible();
  expect(await query()).toBe("edited");
  await expect(panel.synchronized).toBeVisible();

  // After another device cleared the account's filters, only this device has its own.
  const cleared = { artistSelection: [], artistMatch: "any" };
  await account.write("saved-filters", { savedFilters: cleared });
  await page.reload();
  await panel.merge.click();
  await expect(panel.question.or(panel.synchronized)).toBeVisible();
  expect(await query()).toBe("edited");
  await expect(panel.synchronized).toBeVisible();
});

test("the panel reports success and unlocks only after the browser has stored the plan", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await account.write("plans", { attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await page.route("**/api/spotify/sync*", async (route) => {
    await account.write("collections", (await account.read("collections")).payload);
    await route.fulfill({ json: { document: await account.read("collections") } });
  });
  const expectWait = async (button, writes, success) => {
    await expect(button).toBeEnabled();
    const storage = await holdStorage(page);
    await button.click();
    await storage.waiting(writes);
    await expect(success).toHaveCount(0);
    await expect(panel.send).toBeDisabled();
    await storage.release();
    await expect(success).toBeVisible();
    await expect(panel.send).toBeEnabled();
  };
  await expectWait(panel.pull, 1, panel.synchronized);
  expect((await saved(page)).attendance).toEqual({ [fest]: "going" });
  await expectWait(panel.merge, 4, panel.synchronized);
  await expectWait(panel.send, 4, panel.synchronized);
  await expectWait(panel.importPlaylists, 1, panel.synchronized);

  await account.write("plans", { attendance: { [alpine]: "maybe" } });
  await page.reload();
  await panel.sync();
  await expectWait(panel.useOther, 1, panel.resolved);
  expect((await saved(page)).attendance).toEqual({ [alpine]: "maybe" });
});

test("the panel says when the browser could not store the account data", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await account.write("plans", { attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await page.evaluate((name) => {
    const setItem = Storage.prototype.setItem;
    window.rejectPlanWrites = true;
    Storage.prototype.setItem = function (item, value) {
      if (window.rejectPlanWrites && item === name)
        throw new DOMException("Test quota", "QuotaExceededError");
      return setItem.call(this, item, value);
    };
  }, key);
  const attendance = page.locator(".planList select");
  for (const button of [panel.pull, panel.merge, panel.send]) {
    await button.click();
    await expect(panel.notStored).toBeVisible();
    await expect(panel.synchronized).toHaveCount(0);
    await expect(button).toBeEnabled();
    await expect(attendance).toHaveValue("going");
    expect((await saved(page))?.attendance).toBeUndefined();
  }

  // The warning follows the language. A text kept from before the change would never disappear.
  const language = page.locator(".languagePicker select");
  await language.selectOption("de");
  await expect(
    page.locator(".accountSync").getByText("Änderungen konnten nicht gespeichert werden."),
  ).toBeVisible();
  await language.selectOption("en");
  await expect(panel.notStored).toBeVisible();

  await page.evaluate(() => (window.rejectPlanWrites = false));
  await attendance.selectOption("maybe");
  await expect.poll(async () => (await saved(page))?.attendance).toEqual({ [fest]: "maybe" });
  await expect(panel.notStored).toHaveCount(0);
  await panel.sync();
  await expect(panel.synchronized).toBeVisible();
});

test("an action that waits for the storage reports nothing to the next session", async ({
  page,
  newAccount,
}) => {
  const account = await newAccount();
  await account.write("plans", { attendance: { [fest]: "going" } });
  await account.openPlanner(page);
  const panel = controls(page);
  await expect(panel.pull).toBeEnabled();
  const storage = await holdStorage(page);
  await panel.pull.click();
  await storage.waiting(1);
  await page.evaluate(() => window.dispatchEvent(new Event("loud-weekend-authenticated")));
  await expect(panel.pull).toBeEnabled();
  await storage.release();
  await expect(page.locator(".planList select")).toHaveValue("going");
  await storage.waiting(0);
  await expect(panel.synchronized).toHaveCount(0);
  await expect(panel.pull).toBeEnabled();
});

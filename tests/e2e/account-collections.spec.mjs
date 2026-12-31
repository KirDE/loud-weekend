import { test, expect } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
const copy = {
  en: {
    clear: "Clear local data",
    confirm: "Reset local plan",
    import: "Import playlists",
    sync: "Sync now",
    remote: "Use account data on this device",
    merge: "Merge this device into my account",
    last: "Last successful import",
    saved: "Saved imported playlists",
    conflict: "A newer version exists on another device. Nothing was overwritten.",
    keep: "Keep this device",
    failed: "Import failed. Try again later.",
    reconnect: "No valid connection to Spotify. Connect Spotify, then import again.",
  },
  de: {
    clear: "Lokale Daten löschen",
    confirm: "Lokalen Plan zurücksetzen",
    import: "Playlists importieren",
    sync: "Jetzt synchronisieren",
    remote: "Kontodaten auf diesem Gerät verwenden",
    merge: "Dieses Gerät mit meinem Konto zusammenführen",
    last: "Letzter erfolgreicher Import",
    saved: "Gespeicherte importierte Playlists",
    conflict: "Auf einem anderen Gerät gibt es eine neuere Version. Nichts wurde überschrieben.",
    keep: "Dieses Gerät behalten",
    failed: "Import fehlgeschlagen. Versuche es später erneut.",
    reconnect:
      "Keine gültige Verbindung zu Spotify. Verbinde Spotify und starte den Import erneut.",
  },
  ru: {
    clear: "Удалить локальные данные",
    confirm: "Сбросить локальный план",
    import: "Импортировать плейлисты",
    sync: "Синхронизировать",
    remote: "Использовать данные аккаунта на устройстве",
    merge: "Объединить данные устройства с аккаунтом",
    last: "Последний успешный импорт",
    saved: "Сохранённые импортированные плейлисты",
    conflict: "На другом устройстве есть более новая версия. Ничего не перезаписано.",
    keep: "Оставить данные устройства",
    failed: "Не удалось импортировать плейлисты. Повторите попытку позже.",
    reconnect:
      "Нет действующего подключения к Spotify. Подключите Spotify и запустите импорт снова.",
  },
};
const documentKinds = {
  favorites: "FAVORITES",
  collections: "COLLECTIONS",
  "saved-filters": "SAVED_FILTERS",
  plans: "FESTIVAL_PLANS",
};
const userId = "synthetic-user";
for (const [locale, t] of Object.entries(copy))
  test(
    locale +
      " imported Spotify collections survive ordinary/merge sync, reload, second device and conflict UI",
    async ({ page, context }) => {
      const imported = {
        syncedAt: "2026-11-17T22:00:00.000Z",
        playlists: [
          {
            id: "abc",
            name: "Synthetic retained playlist",
            url: "https://open.spotify.com/playlist/abc",
            image: null,
            owner: "Synthetic provider",
            trackCount: 3,
          },
          {
            id: "followed",
            name: "Synthetic uncounted playlist",
            url: "https://open.spotify.com/playlist/followed",
            image: null,
            owner: "Synthetic provider",
            trackCount: null,
          },
        ],
      };
      const docs = {
        collections: {
          id: "collection",
          userId,
          kind: documentKinds.collections,
          revision: 1,
          updatedAt: imported.syncedAt,
          payload: { schemaVersion: 1, playlistFestivals: ["graspop"], spotify: null },
        },
      };
      let waitForCollectionSave;
      let failImport = false,
        conflictNext = false,
        importRevisionConflict = false,
        connected = true,
        invalidImport = true;
      await context.route("**/api/auth/me**", (route) =>
        route.fulfill({
          json: {
            user: {
              id: userId,
              email: "browser-collections@example.test",
              emailVerified: true,
              role: "USER",
            },
          },
        }),
      );
      await context.route("**/api/sync/**", async (route) => {
        const req = route.request(),
          kind = new URL(req.url()).pathname.split("/").filter(Boolean).at(-1);
        if (req.method() === "GET")
          return route.fulfill({ json: { document: docs[kind] ?? null } });
        if (kind === "collections" && waitForCollectionSave) await waitForCollectionSave;
        const body = req.postDataJSON(),
          previous = docs[kind];
        if (kind === "collections" && conflictNext) {
          conflictNext = false;
          docs[kind] = {
            ...previous,
            revision: previous.revision + 1,
            payload: { ...previous.payload, playlistFestivals: ["reading"] },
          };
          return route.fulfill({ status: 409, json: { error: "conflict" } });
        }
        if ((previous?.revision ?? 0) !== body.revision)
          return route.fulfill({ status: 409, json: { error: "conflict" } });
        const payload =
          kind === "collections"
            ? {
                schemaVersion: 1,
                playlistFestivals: body.payload.playlistFestivals,
                playlistExcludedArtists:
                  body.payload.playlistExcludedArtists ?? previous?.payload.playlistExcludedArtists,
                spotify: previous?.payload.spotify ?? null,
              }
            : body.payload;
        docs[kind] = {
          id: previous?.id ?? kind,
          userId,
          kind: documentKinds[kind],
          revision: (previous?.revision ?? 0) + 1,
          updatedAt: imported.syncedAt,
          payload,
        };
        return route.fulfill({ json: { document: docs[kind] } });
      });
      await context.route("**/api/spotify/sync**", async (route) => {
        expect(route.request().headers()["x-sync-account"]).toBe(userId);
        const previous = docs.collections;
        if (!connected)
          return route.fulfill({ status: 409, json: { code: "spotify_connection_required" } });
        if (failImport)
          return route.fulfill({ status: 502, json: { error: "Synthetic upstream failure" } });
        if (importRevisionConflict) {
          importRevisionConflict = false;
          docs.collections = {
            ...previous,
            revision: previous.revision + 1,
            payload: { ...previous.payload, playlistFestivals: ["reading"] },
          };
          return route.fulfill({ status: 409, json: { error: "concurrent device write" } });
        }
        if (route.request().postDataJSON().revision !== previous.revision)
          return route.fulfill({ status: 409, json: { error: "conflict" } });
        if (invalidImport) {
          invalidImport = false;
          return route.fulfill({
            json: {
              document: { ...previous, payload: { ...previous.payload, spotify: imported } },
            },
          });
        }
        docs.collections = {
          ...previous,
          revision: previous.revision + 1,
          payload: { ...previous.payload, spotify: imported },
        };
        return route.fulfill({ json: { document: docs.collections } });
      });
      await page.addInitScript(() => {
        if (!localStorage.getItem("festival-radar-planner-v1"))
          localStorage.setItem(
            "festival-radar-planner-v1",
            JSON.stringify({
              favoriteFestivals: [],
              favoriteArtists: [],
              attendance: {},
              playlistFestivals: ["wacken-open-air"],
              playlistExcludedArtists: ["sample-artist"],
              savedFilters: {
                query: "",
                country: "all",
                announcedOnly: false,
                month: "all",
                ticketsOnly: false,
              },
            }),
          );
      });
      await chooseLanguage(page, locale);
      await page.goto("/planner/");
      const panel = page.locator(".accountSync"),
        link = panel.getByRole("link", { name: "Synthetic retained playlist" });
      await panel.getByRole("button", { name: t.import, exact: true }).click();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(link).toHaveCount(0);
      await panel.getByRole("button", { name: t.import, exact: true }).click();
      await expect(link).toBeVisible();
      await expect(panel.getByRole("heading", { name: t.saved })).toBeVisible();
      await expect(panel.locator(".importedCollections li").nth(1)).toHaveText(
        "Synthetic uncounted playlist",
      );
      await expect(panel.locator("time")).toHaveAttribute("datetime", imported.syncedAt);
      expect(docs.collections.payload.playlistFestivals).toEqual(["graspop", "wacken-open-air"]);
      expect(docs.collections.payload.playlistExcludedArtists).toEqual(["sample-artist"]);
      await panel.getByRole("button", { name: t.sync, exact: true }).click();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      expect(docs.collections.payload.spotify).toEqual(imported);
      await panel.getByRole("button", { name: t.merge, exact: true }).click();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(link).toBeVisible();
      await page.reload();
      await expect(link).toBeVisible();
      await expect(panel.locator("time")).toHaveAttribute("datetime", imported.syncedAt);
      await panel.getByRole("button", { name: t.remote, exact: true }).click();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect
        .poll(() =>
          page.evaluate(() =>
            JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistFestivals.sort(),
          ),
        )
        .toEqual(["graspop", "wacken-open-air"]);
      const other = await context.newPage();
      await other.goto("/planner/");
      await expect(
        other.locator(".accountSync").getByRole("link", { name: "Synthetic retained playlist" }),
      ).toBeVisible();
      await other.close();
      conflictNext = true;
      await panel.getByRole("button", { name: t.sync, exact: true }).click();
      await expect(panel.getByRole("alert")).toContainText(t.conflict);
      await panel.getByRole("button", { name: t.keep, exact: true }).click();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      expect(docs.collections.payload.spotify).toEqual(imported);
      const unsynced = await page.evaluate(() => {
        const key = "festival-radar-planner-v1",
          state = JSON.parse(localStorage.getItem(key));
        Object.assign(state, {
          favoriteFestivals: ["synthetic-local-only"],
          favoriteArtists: ["Synthetic local artist"],
          attendance: { "synthetic-local-only": "maybe" },
          savedFilters: { ...state.savedFilters, query: "unsynchronized filter" },
        });
        localStorage.setItem(key, JSON.stringify(state));
        return state;
      });
      await page.reload();
      await expect(link).toBeVisible();
      importRevisionConflict = true;
      await panel.getByRole("button", { name: t.import, exact: true }).click();
      await expect(panel.getByRole("alert")).toContainText(t.conflict);
      expect(docs.collections.payload.playlistFestivals).toEqual(["reading"]);
      await panel.getByRole("button", { name: t.sync, exact: true }).click();
      await expect(panel.getByRole("alert")).toContainText(t.conflict);
      expect(docs.collections.payload.playlistFestivals).toEqual(["reading"]);
      const useRemote = {
        en: "Use other device",
        de: "Anderes Gerät verwenden",
        ru: "Взять данные другого устройства",
      }[locale];
      await panel.getByRole("button", { name: useRemote, exact: true }).click();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(
            () => JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistFestivals,
          ),
        )
        .toEqual(["reading"]);
      const retained = await page.evaluate(() =>
        JSON.parse(localStorage.getItem("festival-radar-planner-v1")),
      );
      for (const field of ["favoriteFestivals", "favoriteArtists", "attendance", "savedFilters"])
        expect(retained[field]).toEqual(unsynced[field]);

      expect(docs.collections.payload.playlistExcludedArtists).toEqual(["sample-artist"]);
      await page.getByRole("button", { name: t.clear, exact: true }).click();
      await page.getByRole("button", { name: t.confirm, exact: true }).click();
      await expect(page.getByRole("dialog")).not.toBeVisible();
      const builder = await context.newPage();
      await builder.goto("/planner/playlist/");
      const festival = builder.getByRole("checkbox", { name: "Synthetic Fest", exact: true });
      await festival.click();
      await expect(festival).toBeChecked();
      await builder.close();
      // After a local reset, each account document that differs needs an explicit choice.
      for (const kind of ["favorites", "collections"]) {
        const { revision } = docs[kind];
        await panel.getByRole("button", { name: t.sync, exact: true }).click();
        await expect(panel.getByRole("alert")).toContainText(t.conflict);
        expect(docs[kind].revision).toBe(revision);
        await panel.getByRole("button", { name: t.keep, exact: true }).click();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        expect(docs[kind].revision).toBe(revision + 1);
      }
      await panel.getByRole("button", { name: t.sync, exact: true }).click();
      await expect(panel).toHaveAttribute("aria-busy", "false");
      expect(docs.collections.payload.playlistExcludedArtists).toEqual([]);
      expect(docs.collections.payload.spotify).toEqual(imported);
      failImport = true;
      const reset = page.getByRole("button", { name: t.clear, exact: true });
      await expect(reset).toBeEnabled();
      let releaseSave;
      waitForCollectionSave = new Promise((resolve) => {
        releaseSave = resolve;
      });
      const presave = page.waitForRequest(
        (request) =>
          request.method() === "PUT" && /\/api\/sync\/collections\/?$/.test(request.url()),
      );
      try {
        await panel.getByRole("button", { name: t.import, exact: true }).click();
        await presave;
        await expect(reset).toBeDisabled();
      } finally {
        releaseSave();
        waitForCollectionSave = undefined;
      }
      await expect(panel).toHaveAttribute("aria-busy", "false");
      await expect(panel.getByText(t.failed, { exact: true })).toBeVisible();
      await expect(reset).toBeEnabled();
      await expect(link).toBeVisible();
      await expect(panel.locator("time")).toHaveAttribute("datetime", imported.syncedAt);
      expect(docs.collections.payload.playlistExcludedArtists).toEqual([]);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistExcludedArtists,
          ),
        )
        .toEqual([]);
      connected = false;
      await panel.getByRole("button", { name: t.import, exact: true }).click();
      await expect(panel.getByText(t.reconnect, { exact: true })).toBeVisible();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(link).toBeVisible();
    },
  );

test("Spotify import does not restore a selection removed while account sync is pending", async ({
  context,
  page,
}) => {
  const date = "2026-11-17T22:00:00.000Z";
  let replyToWrite, markWriteStarted;
  const releaseWrite = new Promise((resolve) => {
    replyToWrite = resolve;
  });
  const writeStarted = new Promise((resolve) => {
    markWriteStarted = resolve;
  });
  let saved;
  await page.route("**/api/auth/me**", (route) =>
    route.fulfill({
      json: {
        user: {
          id: userId,
          email: "browser-collections@example.test",
          emailVerified: true,
          role: "USER",
        },
      },
    }),
  );
  await page.route("**/api/sync/**", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { document: null } });
    saved = {
      id: "collection",
      userId,
      kind: documentKinds.collections,
      revision: 1,
      updatedAt: date,
      payload: request.postDataJSON().payload,
    };
    markWriteStarted();
    await releaseWrite;
    return route.fulfill({ json: { document: saved } });
  });
  await page.route("**/api/spotify/sync**", (route) =>
    route.fulfill({
      json: {
        document: {
          ...saved,
          revision: 2,
          payload: {
            ...saved.payload,
            spotify: { syncedAt: date, playlists: [] },
          },
        },
      },
    }),
  );

  const builder = await context.newPage();
  await builder.goto("/planner/playlist/");
  const choice = builder.locator(".playlistFestivalGrid input").first();
  await choice.click();
  await expect(choice).toBeChecked();
  await page.goto("/planner/");
  const panel = page.locator(".accountSync");
  await panel.getByRole("button", { name: copy.en.import, exact: true }).click();
  await writeStarted;
  try {
    expect(saved.payload.playlistFestivals).toHaveLength(1);
    await choice.click();
    await expect
      .poll(() =>
        page.evaluate(
          () => JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistFestivals,
        ),
      )
      .toEqual([]);
  } finally {
    replyToWrite();
  }
  await expect(panel.getByText(copy.en.last)).toBeVisible();
  await expect(choice).not.toBeChecked();
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("festival-radar-planner-v1")).playlistFestivals,
      ),
    )
    .toEqual([]);
});

test("sync waits for a successful account baseline before saving", async ({ page }) => {
  const date = "2026-11-17T22:00:00.000Z";
  let releaseRead, markReadStarted;
  const readGate = new Promise((resolve) => {
    releaseRead = resolve;
  });
  const readStarted = new Promise((resolve) => {
    markReadStarted = resolve;
  });
  const docs = {
    collections: {
      id: "existing-collection",
      userId,
      kind: documentKinds.collections,
      revision: 4,
      updatedAt: date,
      payload: { schemaVersion: 1, playlistFestivals: [], spotify: null },
    },
  };
  let writes = 0;
  let failFirstRead = true;
  await page.route("**/api/auth/me**", (route) =>
    route.fulfill({
      json: {
        user: { id: userId, email: "browser-collections@example.test" },
      },
    }),
  );
  await page.route("**/api/sync/**", async (route) => {
    const request = route.request();
    const kind = new URL(request.url()).pathname.split("/").filter(Boolean).at(-1);
    if (request.method() === "GET") {
      if (kind === "collections") {
        markReadStarted();
        await readGate;
        if (failFirstRead) {
          failFirstRead = false;
          return route.fulfill({ status: 503, json: { error: "Unavailable" } });
        }
      }
      return route.fulfill({ json: { document: docs[kind] ?? null } });
    }
    writes++;
    const { payload, revision } = request.postDataJSON();
    const previous = docs[kind];
    expect(revision).toBe(previous?.revision ?? 0);
    docs[kind] = {
      id: previous?.id ?? kind,
      userId,
      kind: documentKinds[kind],
      revision: revision + 1,
      updatedAt: date,
      payload,
    };
    return route.fulfill({ json: { document: docs[kind] } });
  });
  await page.goto("/planner/");
  await readStarted;
  const panel = page.locator(".accountSync");
  const sync = panel.getByRole("button", { name: copy.en.sync, exact: true });
  try {
    await expect(sync).toBeDisabled();
    expect(writes).toBe(0);
  } finally {
    releaseRead();
  }
  await expect(panel.getByText("Sync failed. Reconnect and try again.")).toBeVisible();
  await expect(sync).toBeDisabled();
  expect(writes).toBe(0);
  await page.evaluate(() => window.dispatchEvent(new Event("loud-weekend-authenticated")));
  await sync.click();
  await expect(panel.getByText("Everything is synchronized.")).toBeVisible();
  expect(writes).toBe(4);
  expect(docs.collections.revision).toBe(5);
});

test("signing out removes the private account view but keeps device choices", async ({
  context,
  page,
}) => {
  const date = "2026-11-17T22:00:00.000Z";
  let signedIn = true;
  await page.route("**/api/auth/me**", (route) => {
    if (!signedIn) return route.fulfill({ status: 401 });
    return route.fulfill({
      json: {
        user: { id: userId, email: "browser-collections@example.test" },
      },
    });
  });
  await page.route("**/api/auth/logout**", (route) => {
    signedIn = false;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/sync/**", (route) => {
    const kind = new URL(route.request().url()).pathname.split("/").filter(Boolean).at(-1);
    const document =
      signedIn && kind === "collections"
        ? {
            id: "private-collection",
            userId,
            kind: documentKinds.collections,
            revision: 1,
            updatedAt: date,
            payload: {
              schemaVersion: 1,
              playlistFestivals: [],
              spotify: {
                syncedAt: date,
                playlists: [
                  {
                    id: "private",
                    name: "Synthetic private playlist",
                    url: "https://open.spotify.com/playlist/private",
                    image: null,
                    owner: "Synthetic provider",
                    trackCount: 1,
                  },
                ],
              },
            },
          }
        : null;
    return route.fulfill({ json: { document } });
  });
  const builder = await context.newPage();
  await builder.goto("/planner/playlist/");
  const choice = builder.locator(".playlistFestivalGrid input").first();
  await choice.click();
  await expect(choice).toBeChecked();
  const selection = () =>
    page.evaluate(
      () => JSON.parse(localStorage.getItem("festival-radar-planner-v1"))?.playlistFestivals,
    );
  await page.goto("/planner/");
  const panel = page.locator(".accountSync");
  await expect(panel.getByRole("link", { name: "Synthetic private playlist" })).toBeVisible();
  await expect.poll(selection).toHaveLength(1);
  const saved = await selection();

  await page.evaluate(() => {
    window.addEventListener("loud-weekend-signed-out", () => {
      const count = Number(sessionStorage.getItem("signed-out-events") ?? 0);
      sessionStorage.setItem("signed-out-events", String(count + 1));
    });
  });
  await page.locator(".accountButton").click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    panel.getByText("Sign in from the Account menu to enable cross-device sync."),
  ).toBeVisible();
  await expect(panel.getByRole("link", { name: "Synthetic private playlist" })).toHaveCount(0);
  await expect(choice).toBeChecked();
  expect(await selection()).toEqual(saved);
  expect(await page.evaluate(() => sessionStorage.getItem("signed-out-events"))).toBe("1");
});

test("a failed account baseline can be retried without starting any writes", async ({ page }) => {
  const docs = new Map([
    [
      "collections",
      {
        id: "existing-collection",
        userId,
        kind: documentKinds.collections,
        revision: 4,
        updatedAt: "2026-11-17T22:00:00.000Z",
        payload: { schemaVersion: 1, playlistFestivals: [], spotify: null },
      },
    ],
  ]);
  let failed = true;
  const writes = [];
  await page.route("**/api/auth/me**", (route) =>
    route.fulfill({
      json: {
        user: { id: userId, email: "browser-collections@example.test" },
      },
    }),
  );
  await page.route("**/api/sync/**", async (route) => {
    const request = route.request();
    const kind = new URL(request.url()).pathname.split("/").filter(Boolean).at(-1);
    const previous = docs.get(kind);
    if (request.method() === "GET") {
      if (kind === "collections" && failed) return route.fulfill({ status: 503 });
      return route.fulfill({ json: { document: previous ?? null } });
    }
    const { payload, revision } = request.postDataJSON();
    writes.push([kind, revision]);
    expect(revision).toBe(previous?.revision ?? 0);
    const document = {
      id: previous?.id ?? kind,
      userId,
      kind: documentKinds[kind],
      payload,
      revision: revision + 1,
    };
    docs.set(kind, document);
    return route.fulfill({ json: { document } });
  });
  await page.goto("/planner/");
  const panel = page.locator(".accountSync");
  const sync = panel.getByRole("button", { name: copy.en.sync, exact: true });
  await expect(panel.getByText("Sync failed. Reconnect and try again.")).toBeVisible();
  await expect(sync).toBeDisabled();
  await expect(panel.getByRole("button", { name: copy.en.import, exact: true })).toBeDisabled();
  expect(writes).toEqual([]);

  failed = false;
  await panel.getByRole("button", { name: "Retry account sync setup" }).click();
  await expect(sync).toBeEnabled();
  expect(writes).toEqual([]);
  await sync.click();
  await expect(panel.getByText("Everything is synchronized.")).toBeVisible();
  expect(writes).toEqual([
    ["favorites", 0],
    ["collections", 4],
    ["plans", 0],
    ["saved-filters", 0],
  ]);
});

test("session lookup errors are retryable and never start account sync", async ({ page }) => {
  let reply = { status: 503 };
  const syncRequests = [];
  await page.route("**/api/auth/me**", (route) => route.fulfill(reply));
  await page.route("**/api/sync/**", (route) => {
    const request = route.request();
    const kind = new URL(request.url()).pathname.split("/").filter(Boolean).at(-1);
    syncRequests.push([request.method(), kind]);
    return route.fulfill({ json: { document: null } });
  });
  await page.goto("/planner/");
  const panel = page.locator(".accountSync");
  const retry = panel.getByRole("button", { name: "Retry account sync setup" });
  const login = panel.getByText("Sign in from the Account menu to enable cross-device sync.");
  await expect(retry).toBeVisible({ timeout: 4000 });
  await expect(login).toHaveCount(0);
  expect(syncRequests).toEqual([]);

  reply = { json: { user: { id: "", email: "browser-collections@example.test" } } };
  const malformed = page.waitForResponse((response) => response.url().includes("/api/auth/me"));
  await retry.click();
  await malformed;
  await expect(retry).toBeVisible();
  expect(syncRequests).toEqual([]);

  reply = { status: 401 };
  await retry.click();
  await expect(login).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(syncRequests).toEqual([]);

  reply = { json: { user: { id: userId, email: "browser-collections@example.test" } } };
  await page.evaluate(() => window.dispatchEvent(new Event("loud-weekend-authenticated")));
  await expect(panel.getByRole("button", { name: copy.en.sync, exact: true })).toBeEnabled();
  expect(syncRequests.toSorted()).toEqual([
    ["GET", "budgets"],
    ["GET", "collections"],
    ["GET", "favorites"],
    ["GET", "plans"],
    ["GET", "saved-filters"],
    ["GET", "season-attendance"],
  ]);
});

const accountOperations = [
  ["collection save", ["PUT", "/api/sync/collections", "Import playlists"]],
  ["Spotify import", ["POST", "/api/spotify/sync", "Import playlists"]],
  ["plan share", ["POST", "/api/share", "Create public plan link"]],
];

for (const [operation, [method, path, button]] of accountOperations) {
  test(`changing accounts discards a delayed ${operation} acknowledgement`, async ({ page }) => {
    let account = userId;
    let providerCalls = 0;
    const date = "2026-11-17T22:00:00.000Z";
    const membership = (id) => ({
      id: "plan-" + id,
      userId: id,
      kind: documentKinds.plans,
      revision: 1,
      payload: { attendance: {} },
    });
    const collection = (id, revision, payload = { playlistFestivals: [] }) => ({
      id: "collection-" + id,
      userId: id,
      kind: documentKinds.collections,
      revision,
      payload,
    });
    await page.addInitScript(
      ([targetMethod, targetPath]) => {
        const fetchOriginal = window.fetch.bind(window);
        window.fetch = async (url, options) => {
          const response = await fetchOriginal(url, options);
          if (url === targetPath && options?.method === targetMethod) {
            const json = response.json.bind(response);
            response.json = async () => {
              const body = await json();
              // Model data already decoded after transport finished and before the caller can apply it.
              await new Promise((resolve) => {
                window.releaseAccountResult = resolve;
                window.delayedAccountSignal = options.signal;
              });
              return body;
            };
          }
          return response;
        };
      },
      [method, path],
    );
    await page.route("**/api/auth/me**", (route) =>
      route.fulfill({ json: { user: { id: account, email: account + "@example.test" } } }),
    );
    await page.route("**/api/sync/**", (route) => {
      const request = route.request();
      if (request.method() === "PUT") {
        const { accountId, payload } = request.postDataJSON();
        return route.fulfill({ json: { document: collection(accountId, 1, payload) } });
      }
      const plan = new URL(request.url()).pathname.split("/").filter(Boolean).at(-1) === "plans";
      return route.fulfill({ json: { document: plan ? membership(account) : null } });
    });
    await page.route("**/api/share**", (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { share: null } });
      expect(route.request().headers()["x-sync-account"]).toBe(userId);
      return route.fulfill({
        json: { share: { slug: "plan1-abcdefghijklmnopqrstuvwx", expiresAt: date } },
      });
    });
    await page.route("**/api/spotify/sync**", (route) => {
      providerCalls++;
      expect(route.request().headers()["x-sync-account"]).toBe(userId);
      return route.fulfill({
        json: {
          document: collection(userId, 2, {
            schemaVersion: 1,
            playlistFestivals: [],
            spotify: {
              syncedAt: date,
              playlists: [
                {
                  id: "fixture",
                  name: "Synthetic old account playlist",
                  url: "https://open.spotify.com/playlist/fixture",
                  image: null,
                  owner: "Synthetic provider",
                  trackCount: 1,
                },
              ],
            },
          }),
        },
      });
    });

    await page.goto("/planner/");
    const panel = page.locator(".accountSync");
    const sync = panel.getByRole("button", { name: copy.en.sync, exact: true });
    await expect(sync).toBeEnabled();
    if (operation === "plan share")
      await panel
        .getByRole("checkbox", { name: "I agree to share my festival attendance." })
        .check();
    await panel.getByRole("button", { name: button, exact: true }).click();
    await page.waitForFunction(() => typeof window.releaseAccountResult === "function");
    await expect(sync).toBeDisabled();
    account = "new-synthetic-account";
    await page.evaluate(() => {
      window.dispatchEvent(new Event("loud-weekend-signed-out"));
      window.dispatchEvent(new Event("loud-weekend-authenticated"));
    });
    await expect(panel.getByText(account + "@example.test")).toBeVisible();
    await expect(sync).toBeEnabled();
    expect(await page.evaluate(() => window.delayedAccountSignal?.aborted)).toBe(true);
    await page.evaluate(async () => {
      window.releaseAccountResult();
      // The next frame comes after the already decoded acknowledgement's continuations.
      await new Promise(requestAnimationFrame);
    });
    await expect(panel.getByText("Everything is synchronized.")).toHaveCount(0);
    await expect(panel.getByText(/(Sync|Import) failed\./)).toHaveCount(0);
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await expect(panel.getByRole("link", { name: "Synthetic old account playlist" })).toHaveCount(
      0,
    );
    await expect(panel.getByRole("link", { name: /\/share\/plan1-/ })).toHaveCount(0);
    expect(providerCalls).toBe(operation === "Spotify import" ? 1 : 0);
  });
}

import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const copy = {
  en: [
    "Sign in to Loud Weekend before",
    "Sign in to Loud Weekend",
    "Connect Spotify",
    "Connect Spotify before",
    "connection is currently unavailable",
    "export deduplicated artist list",
  ],
  de: [
    "Melde dich bei Loud Weekend an",
    "Bei Loud Weekend anmelden",
    "Spotify verbinden",
    "Verbinde Spotify, bevor",
    "derzeit nicht verfügbar",
    "eindeutige Künstlerliste exportieren",
  ],
  ru: [
    "Войдите в Loud Weekend, чтобы",
    "Войти в Loud Weekend",
    "Подключить Spotify",
    "Подключите Spotify перед",
    "Подключение Spotify сейчас недоступно",
    "экспорт уникального списка артистов",
  ],
};
for (const [lang, [signin, action, connect, disconnected, unavailable, fallback]] of Object.entries(
  copy,
)) {
  test(`${lang} playlist recovery does not submit without an explicit create`, async ({ page }) => {
    await page.addInitScript(() => {
      const key = "festival-radar-planner-v1";
      if (!localStorage.getItem(key))
        localStorage.setItem(
          key,
          JSON.stringify({
            playlistFestivals: ["synthetic-fest", "synthetic-west"],
            playlistExcludedArtists: ["sample-artist"],
          }),
        );
    });
    let access = "guest";
    let attempts = 0;
    await page.route("**/api/spotify/status/", (route) =>
      route.fulfill(
        access === "guest"
          ? { status: 401, json: { error: "auth" } }
          : access === "unavailable"
            ? { status: 503, json: { code: "spotify_unavailable" } }
            : { json: { connected: access === "connected" } },
      ),
    );
    await page.route("**/api/spotify/selection-playlist", (route) => {
      attempts++;
      expect(route.request().postDataJSON().depth).toBe("deep");
      expect(route.request().postDataJSON()).toMatchObject({
        artistSlugs: ["second-artist"],
        editions: [
          { festivalSlug: "synthetic-fest", editionYear: 2027 },
          { festivalSlug: "synthetic-west", editionYear: 2027 },
        ],
      });
      return route.fulfill(
        attempts === 1
          ? { status: 401, json: { error: "expired" } }
          : { status: 409, json: { code: "spotify_connection_required" } },
      );
    });
    await page.route("**/api/spotify/connect/?planner=playlist", (route) => {
      access = "unavailable";
      return route.fulfill({
        status: 302,
        headers: { location: "/planner/playlist/?spotify=unavailable" },
      });
    });
    await chooseLanguage(page, lang);
    await page.goto("/planner/playlist/");
    const status = page.locator(".playlistStatus");
    const panel = status.locator("..");
    const depth = panel.getByRole("combobox");
    const create = panel.locator(".primaryButton");
    await expect(status).toHaveAttribute("role", "status");
    await expect(status).toContainText(signin);
    await expect(create).toBeDisabled();
    await expect(panel.getByRole("link", { name: connect })).toHaveCount(0);
    await depth.selectOption("deep");
    await panel.getByRole("button", { name: action, exact: true }).click();
    await expect(page.locator(".accountPopover")).toBeVisible();
    await page.locator(".accountPopover input[type=email]").press("Escape");

    const reflectAuthChange = () =>
      page.evaluate(() => window.dispatchEvent(new Event("loud-weekend-authenticated")));
    access = "disconnected";
    await reflectAuthChange();
    await expect(status).toContainText(disconnected);
    await expect(create).toBeDisabled();
    await expect(panel.getByRole("link", { name: connect })).toBeVisible();
    expect(attempts).toBe(0);

    access = "connected";
    await reflectAuthChange();
    await create.click();
    await expect(status).toContainText(signin);
    await reflectAuthChange();
    await create.click();
    await expect(status).toContainText(disconnected);
    await panel.getByRole("link", { name: connect }).click();
    await expect(status).toContainText(unavailable);
    await expect(depth).toHaveValue("deep");
    await panel.getByText(fallback, { exact: false }).click();
    await expect(panel.locator('a[download$=".txt"]')).toHaveAttribute("href", /Second%20Artist/);
    expect(attempts).toBe(2);
  });
}

for (const authenticate of [false, true]) {
  test(`in-place sign-in ${authenticate ? "success" : "dismissal"} does not leave a redirect snapshot`, async ({
    page,
  }) => {
    let signedIn = false;
    await page.addInitScript(() => {
      const key = "festival-radar-planner-v1";
      if (!localStorage.getItem(key))
        localStorage.setItem(key, JSON.stringify({ playlistFestivals: ["synthetic-fest"] }));
    });
    await page.route("**/api/auth/me", (route) =>
      route.fulfill({
        json: { user: signedIn ? { id: "fixture", email: "fixture@example.test" } : null },
      }),
    );
    await page.route("**/api/auth/login", (route) => {
      signedIn = true;
      return route.fulfill({ json: { user: { id: "fixture", email: "fixture@example.test" } } });
    });
    await page.route("**/api/spotify/status/", (route) =>
      route.fulfill(signedIn ? { json: { connected: true } } : { status: 401, json: {} }),
    );
    await page.goto("/planner/playlist/");
    const panel = page.locator(".playlistStatus").locator("..");
    const depth = panel.getByRole("combobox");
    await depth.selectOption("deep");
    await panel.getByRole("button", { name: "Sign in to Loud Weekend", exact: true }).click();
    const account = page.locator(".accountPopover");
    await expect(account).toBeVisible();
    if (authenticate) {
      await account.locator('input[type="email"]').fill("fixture@example.test");
      await account.locator('input[type="password"]').fill("synthetic-password");
      await account.locator('form button[type="submit"]').first().click();
      await expect(panel.locator(".primaryButton")).toBeEnabled();
    } else {
      await account.locator('input[type="email"]').press("Escape");
      await expect(account).toHaveCount(0);
    }
    await expect(depth).toHaveValue("deep");
    await depth.selectOption("quick");
    await page.reload();
    if (authenticate) await expect(panel.locator(".primaryButton")).toBeEnabled();
    else
      await expect(
        panel.getByText("Sign in to Loud Weekend before", { exact: false }),
      ).toBeVisible();
    await expect(depth).toHaveValue("quick");
  });
}

test("Google form navigation preserves the selected depth for its return", async ({ page }) => {
  let signedIn = false;
  await page.addInitScript(() => {
    const key = "festival-radar-planner-v1";
    if (!localStorage.getItem(key))
      localStorage.setItem(key, JSON.stringify({ playlistFestivals: ["synthetic-fest"] }));
  });
  await page.route("**/api/auth/google/status/", (route) =>
    route.fulfill({ json: { available: true } }),
  );
  await page.route("**/api/auth/google/start/?mode=login", (route) => {
    expect(route.request().method()).toBe("POST");
    signedIn = true;
    // Google always returns to the plan, wherever the visitor started.
    return route.fulfill({ status: 303, headers: { location: "/planner/?google=connected" } });
  });
  await page.route("**/api/spotify/status/", (route) =>
    route.fulfill(signedIn ? { json: { connected: true } } : { status: 401, json: {} }),
  );
  await page.goto("/planner/playlist/");
  const panel = page.locator(".playlistStatus").locator("..");
  const depth = panel.getByRole("combobox");
  await depth.selectOption("deep");
  await panel.getByRole("button", { name: "Sign in to Loud Weekend", exact: true }).click();
  await page.getByRole("button", { name: "Continue with Google" }).click();
  await expect(page).toHaveURL(/\/planner\/playlist\/$/);
  await expect(panel.locator(".primaryButton")).toBeEnabled();
  await expect(depth).toHaveValue("deep");
  await expect(page.locator(".accountPopover").getByRole("status")).toBeVisible();
  await page.reload();
  await expect(depth).toHaveValue("quick");
});

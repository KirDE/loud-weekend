import { expect, test } from "@playwright/test";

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
    await page.route(`**/api/spotify/connect/?planner=${lang}`, (route) => {
      access = "unavailable";
      return route.fulfill({
        status: 302,
        headers: { location: `/${lang}/planner/?spotify=unavailable` },
      });
    });
    await page.goto(`/${lang}/planner/`);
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

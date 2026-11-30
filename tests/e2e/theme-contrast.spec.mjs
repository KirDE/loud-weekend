import { expect, test } from "@playwright/test";
test.use({ serviceWorkers: "block" });

async function textContrast(locator) {
  return locator.evaluate((element) => {
    const channels = (color) => color.match(/[\d.]+/g).map(Number);
    const luminance = (color) =>
      color.reduce((sum, channel, index) => {
        const value = channel / 255;
        const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        return sum + linear * [0.2126, 0.7152, 0.0722][index];
      }, 0);
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const [r, g, b, alpha = 1] = channels(getComputedStyle(node).backgroundColor);
      layers.push({ rgb: [r, g, b], alpha });
      if (alpha === 1) break;
    }
    const background = layers.reduceRight(
      (base, { rgb, alpha }) =>
        rgb.map((value, index) => value * alpha + base[index] * (1 - alpha)),
      [255, 255, 255],
    );
    const colors = [
      luminance(channels(getComputedStyle(element).color).slice(0, 3)),
      luminance(background),
    ];
    return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05);
  });
}

for (const language of ["en", "de", "ru"]) {
  test(`${language} artist chips stay readable on narrow interactive cards`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      await page.goto(`/${language}/`);
      await expect(page.locator(".filterBar .search")).toHaveAttribute("data-ready", "true");
      const toggle = page.locator(".themeToggle");
      if (theme === "dark") await toggle.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.mouse.move(0, 0);

      const card = page.locator(".festivalCard").filter({
        has: page.getByRole("heading", { name: "Synthetic Fest", exact: true }),
      });
      const chip = card.locator(".artists span").first();
      const link = card.locator(":scope > a");
      await expect(chip).toBeVisible();
      await expect(chip).toHaveText("Sample Artist");
      await card.scrollIntoViewIfNeeded();
      const inspectChip = async (state) => {
        const colors = await chip.evaluate((element) => {
          const { color, backgroundColor } = getComputedStyle(element);
          return { color, backgroundColor };
        });
        const contrast = await textContrast(chip);
        console.log(language, theme, state, colors, contrast.toFixed(2));
        await card.screenshot({ path: testInfo.outputPath(`${theme}-${state}.png`) });
        expect.soft(contrast, `${theme} ${state} chip contrast`).toBeGreaterThanOrEqual(4.5);
      };
      await inspectChip("default");
      await card.hover();
      await expect(card).toHaveCSS("background-color", "rgb(215, 255, 63)");
      await inspectChip("hover");
      await page.mouse.move(0, 0);
      await expect(card).not.toHaveCSS("background-color", "rgb(215, 255, 63)");
      await card.locator(".compareButton").focus();
      await page.keyboard.press("Tab");
      await expect(link).toBeFocused();
      expect(await link.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
      await inspectChip("focus");

      // Keep the actual component and layout; supply a deliberately unbroken test label.
      await chip.evaluate((element) => {
        element.textContent = "LongFixtureArtistName".repeat(4);
      });
      const [chipBox, cardBox] = await Promise.all([chip.boundingBox(), card.boundingBox()]);
      expect.soft(chipBox.x + chipBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
      expect
        .soft(await chip.evaluate((element) => element.scrollWidth))
        .toBeLessThanOrEqual(Math.ceil(chipBox.width));
    }
  });

  test(`${language} card labels and detail notes meet AA contrast in both themes`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const theme of ["light", "dark"]) {
      await page.goto(`/${language}/`);
      await expect(page.locator(".filterBar .search")).toHaveAttribute("data-ready", "true");
      const toggle = page.locator(".themeToggle");
      if (theme === "dark") await toggle.click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.mouse.move(0, 0);

      const card = page.locator(".festivalCard").first();
      const label = card.locator(".cardFoot b");
      await expect(label).toBeVisible();
      expect.soft(await textContrast(label), `${theme} card label`).toBeGreaterThanOrEqual(4.5);
      const cardLink = card.locator(":scope > a");
      await cardLink.focus();
      await expect(cardLink).toBeFocused();
      await expect
        .poll(() => textContrast(label), { message: `${theme} focused card label` })
        .toBeGreaterThanOrEqual(4.5);

      await page.goto(`/${language}/festivals/synthetic-south/`);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      for (const selector of [".sourceNote > p", ".timetableEmpty > div > span"]) {
        const note = page.locator(selector).first();
        await expect(note).toBeVisible();
        expect.soft(await textContrast(note), `${theme} ${selector}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
}

const playlistCopy = {
  en: "Create private Spotify playlist",
  de: "Private Spotify-Playlist erstellen",
  ru: "Создать приватный плейлист Spotify",
};

for (const [language, create] of Object.entries(playlistCopy)) {
  for (const theme of ["light", "dark"]) {
    test(`${language} playlist feedback contrast in ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(() => {
        localStorage.setItem(
          "festival-radar-planner-v1",
          JSON.stringify({ playlistFestivals: ["synthetic-fest"] }),
        );
      });
      let connected = false;
      await page.route("**/api/spotify/status/", (route) =>
        connected
          ? route.fulfill({ json: { connected: true } })
          : route.fulfill({ status: 401, json: { error: "Fixture signed out" } }),
      );
      await page.goto(`/${language}/planner/`);
      if (theme === "dark") await page.locator(".themeToggle").click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const button = page.getByRole("button", { name: create });
      const status = page.locator(".playlistStatus");
      await expect(status).toHaveAttribute("role", "status");
      const signInActions = {
        en: "Sign in to Loud Weekend",
        de: "Bei Loud Weekend anmelden",
        ru: "Войти в Loud Weekend",
      };
      await expect(
        status.locator("..").getByRole("button", { name: signInActions[language], exact: true }),
      ).toBeVisible();
      await expect(button).toBeDisabled();
      await status.screenshot({ path: testInfo.outputPath("signed-out.png") });
      expect.soft(await textContrast(status), "signed-out feedback").toBeGreaterThanOrEqual(4.5);
      connected = true;
      await page.evaluate(() => window.dispatchEvent(new Event("loud-weekend-authenticated")));

      const endpoint = /\/api\/spotify\/selection-playlist\/?$/;
      await page.route(endpoint, (route) =>
        route.fulfill({ status: 502, json: { error: "Fixture provider failure" } }),
      );
      await button.click();
      await expect(status).toHaveClass(/\berror\b/);
      expect.soft(await textContrast(status), "provider failure").toBeGreaterThanOrEqual(4.5);
      await page.unroute(endpoint);
      const playlistUrl = "https://open.spotify.com/playlist/synthetic";
      await page.route(endpoint, (route) =>
        route.fulfill({ status: 200, json: { playlistUrl, trackCount: 2, unresolved: [] } }),
      );
      await button.click();
      await expect(status).toHaveClass(/\bcreated\b/);
      const link = status.getByRole("link");
      await expect(link).toHaveAttribute("href", playlistUrl);
      await status.screenshot({ path: testInfo.outputPath("created.png") });
      expect.soft(await textContrast(status), "success feedback").toBeGreaterThanOrEqual(4.5);
      expect.soft(await textContrast(link), "success link").toBeGreaterThanOrEqual(4.5);
    });
  }
}

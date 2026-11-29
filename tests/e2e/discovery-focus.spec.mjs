import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

async function inspectFocus(page, control, name, info) {
  await expect(control).toBeFocused();
  const style = await control.evaluate((element) => {
    const { outlineStyle, outlineWidth, outlineColor, color } = getComputedStyle(element);
    return {
      focusVisible: element.matches(":focus-visible"),
      style: outlineStyle,
      width: parseFloat(outlineWidth),
      color: outlineColor,
      ink: color,
    };
  });
  console.log(name, style);
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
  expect.soft(style.focusVisible, name).toBe(true);
  expect.soft(style.style, name).toBe("solid");
  expect.soft(style.width, name).toBeGreaterThanOrEqual(2);
}

for (const theme of ["light", "dark"]) {
  test(`discovery search and working map show keyboard focus in ${theme}`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width: 960, height: 900 });
    await page.goto("/en/");
    const search = page.locator(".filterBar .search");
    await expect(search).toHaveAttribute("data-ready", "true");
    if (theme === "dark") await page.locator(".themeToggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);

    const input = search.getByRole("textbox");
    await input.focus();
    await page.keyboard.press("Shift+Tab");
    await expect(input).not.toBeFocused();
    await page.keyboard.press("Tab");
    await inspectFocus(page, input, "search", info);

    const map = page.locator(".festivalLocationMap");
    await map.getByRole("button", { name: "Show festival map" }).press("Enter");
    const region = map.getByRole("region");
    await expect(region).toBeFocused();
    const markers = map.locator(".festivalLocationMarker");
    const firstMarker = markers.first();
    await expect(firstMarker).toBeVisible();
    await page.keyboard.press("Tab");
    await inspectFocus(page, firstMarker, "marker", info);
    await page.keyboard.press("Enter");
    const popup = map.locator(".festivalLocationPopup");
    await expect(popup.getByRole("link").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(firstMarker).toBeFocused();
    await expect(popup).toBeHidden();

    const controls = map.locator(".festivalLocationToolbar button");
    await expect(controls).toHaveCount(7);
    await markers.last().focus();
    for (let index = 0; index < 7; index++) {
      await page.keyboard.press("Tab");
      await inspectFocus(page, controls.nth(index), `map-control-${index}`, info);
    }
    await page.keyboard.press("Shift+Tab");
    await expect(controls.nth(5)).toBeFocused();
  });
}

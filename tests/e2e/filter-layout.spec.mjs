import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

for (const locale of ["en", "de", "ru"]) {
  test(`the filter row is compact and shows every label in full (${locale})`, async ({ page }) => {
    await chooseLanguage(page, locale);
    await page.goto("/");
    const bar = page.locator(".filterBar");
    await expect(bar.locator(".search")).toHaveAttribute("data-ready", "true");
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const search = bar.locator(".search input");
    // Active filters add "Clear all" and their number. The name of a country can be long.
    for (const query of ["", "?filters=1&weekend=1&ticketsOnly=1", "?filters=1&country=GB"]) {
      await page.evaluate((query) => history.pushState(null, "", `/${query}`), query);
      await expect(bar.locator(".clearFilters")).toHaveCount(query ? 1 : 0);
      for (const width of [320, 360, 390, 768, 901, 1101, 1280, 1440, 1920]) {
        await page.setViewportSize({ width, height: 1000 });
        const layout = await bar.evaluate((node) => {
          const controls = [...node.querySelectorAll(":scope > :is(.search, select, button)")];
          const input = node.querySelector(".search input");
          const { font, paddingLeft, paddingRight } = getComputedStyle(input);
          const context = document.createElement("canvas").getContext("2d");
          context.font = font;
          const placeholder =
            context.measureText(input.placeholder).width +
            parseFloat(paddingLeft) +
            parseFloat(paddingRight);
          // The width that a select takes for its value and its arrow.
          const natural = (select) => {
            select.style.cssText = "flex: none; width: max-content";
            const { width } = select.getBoundingClientRect();
            select.removeAttribute("style");
            return width;
          };
          return {
            tops: controls.map((control) => Math.round(control.getBoundingClientRect().top)),
            height: node.getBoundingClientRect().height,
            background: getComputedStyle(node).backgroundColor,
            position: getComputedStyle(node).position,
            fieldText: Math.min(
              ...controls
                .filter((control) => !control.matches("button"))
                .map((control) => control.querySelector("input") ?? control)
                .map((field) => parseFloat(getComputedStyle(field).fontSize)),
            ),
            overflow: document.documentElement.scrollWidth - innerWidth,
            cut: [
              ...(placeholder > input.getBoundingClientRect().width ? [input.placeholder] : []),
              ...[...node.querySelectorAll(":scope > select")]
                .filter((select) => natural(select) > select.getBoundingClientRect().width + 1)
                .map((select) => select.selectedOptions[0].text),
              ...[...node.querySelectorAll(":scope > button")]
                .filter((button) => button.scrollWidth > button.clientWidth)
                .map((button) => button.textContent),
            ],
          };
        });
        const where = `${width}px, ${query || "no filter"}`;
        expect(layout.overflow, where).toBeLessThanOrEqual(0);
        expect(layout.cut, where).toEqual([]);
        expect(layout.background, where).toBe("rgb(23, 23, 18)");
        // Only a bar that covers little stays on screen: one row, or two with active filters.
        expect(layout.position, where).toBe(width > 900 ? "sticky" : "static");
        if (width > 900) expect(layout.height, where).toBeLessThanOrEqual(130);
        // Safari on iOS zooms in on a field with smaller text.
        if (width <= 600) expect(layout.fieldText, where).toBeGreaterThanOrEqual(16);
        if (query.includes("country")) continue;
        const oneRow = width > (query ? 1100 : 900);
        if (oneRow) expect(new Set(layout.tops).size, where).toBe(1);
        if (width > 600 || !query)
          expect(layout.height, where).toBeLessThanOrEqual(oneRow ? 80 : width > 600 ? 130 : 200);
      }
    }
    await search.fill("no-such-festival");
    await bar.locator(".clearFilters").click();
    await expect(page).toHaveURL("/");
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
    await expect(bar.locator(".clearFilters")).toHaveCount(0);
  });
}

for (const [width, path, height] of [
  [1363, "/", 66],
  [901, "/?filters=1&weekend=1", 122],
]) {
  test(`the bar stays on screen, and focus never moves behind it (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(path);
    const bar = page.locator(".filterBar");
    await expect(bar.locator(".search")).toHaveAttribute("data-ready", "true");
    expect((await bar.boundingBox()).height).toBe(height);
    const compare = page.locator(".festivalCard .compareButton");
    await compare.nth(0).click();
    await compare.nth(1).click();
    await compare
      .last()
      .evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    expect((await bar.boundingBox()).y).toBe(0);
    // Backwards through the cards, the tools and the comparison: each control appears below the bar.
    await compare.last().focus();
    const first = page.locator(".compareHeading button").first();
    for (let step = 0; step < 60; step++) {
      await page.keyboard.press("Shift+Tab");
      const covered = () =>
        page.evaluate(() => {
          const bar = document.querySelector(".filterBar").getBoundingClientRect();
          return document.activeElement.getBoundingClientRect().top < bar.bottom;
        });
      await expect.poll(covered, `step ${step}`).toBe(false);
      if (await first.evaluate((node) => node === document.activeElement)) return;
    }
    throw new Error("The comparison was not reached");
  });
}

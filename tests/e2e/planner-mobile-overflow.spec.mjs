import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

for (const width of [320, 375, 390]) {
  test(`lineup builder stays inside the mobile page at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/planner/playlist/");
    await expect(page.locator(".playlistFestivalGrid label").first()).toBeVisible();

    const geometry = await page.evaluate(() => {
      const grid = document.querySelector(".playlistFestivalGrid");
      const box = grid?.getBoundingClientRect();
      const labels = [...(grid?.querySelectorAll("label") || [])].map((label) => {
        const labelBox = label.getBoundingClientRect();
        return { left: labelBox.left, right: labelBox.right };
      });
      return {
        viewport: window.innerWidth,
        gridWidth: grid?.scrollWidth,
        gridClientWidth: grid?.clientWidth,
        left: box?.left,
        right: box?.right,
        labels,
      };
    });

    expect(geometry.labels.length, JSON.stringify(geometry)).toBeGreaterThan(0);
    expect(geometry.gridWidth, JSON.stringify(geometry)).toBe(geometry.gridClientWidth);
    expect(geometry.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(0);
    expect(geometry.right, JSON.stringify(geometry)).toBeLessThanOrEqual(width);
    for (const label of geometry.labels) {
      expect(label.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.left);
      expect(label.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.right);
    }
  });
}

test("the German calendar heading is readable as a whole on narrow phones", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await chooseLanguage(page, "de");
  await page.goto("/planner/calendar/");
  const heading = page.getByRole("heading", { level: 2, name: "Festivalkalender" });
  await expect(heading).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => null));
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    // The page clips a word that is too wide, so its scroll width would not show it.
    const text = await heading.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const section = element.closest("section").getBoundingClientRect();
      return { right: range.getBoundingClientRect().right, limit: section.right };
    });
    expect(text.right, `${width}px`).toBeLessThanOrEqual(text.limit);
  }
});

for (const [locale, widths] of [
  ["en", [320, 340, 375, 390, 454, 768, 1280]],
  ["de", [320, 454, 768]],
  ["ru", [320, 454, 768]],
]) {
  for (const width of widths) {
    test(`${locale} saved festival attendance is reachable at ${width}px`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      // Seed only once; reload must read the actual attendance written by the UI.
      await page.addInitScript(() => {
        if (sessionStorage.getItem("seeded-planner-layout")) return;
        sessionStorage.setItem("seeded-planner-layout", "1");
        localStorage.setItem(
          "festival-radar-planner-v1",
          JSON.stringify({ favoriteFestivals: ["synthetic-fest"] }),
        );
      });
      await chooseLanguage(page, locale);
      await page.goto("/planner/");
      const row = page.locator(".planList article").first();
      const attendance = row.getByRole("combobox");
      await expect(attendance).toBeEnabled();
      await row.evaluate((element) => {
        element.querySelector("h3 a").textContent = "VeryLongFestivalNameWithoutSpaces".repeat(3);
        element.querySelector("span").textContent = "Сверхдлинноеназваниегорода".repeat(3);
      });
      await row.scrollIntoViewIfNeeded();
      if (locale === "en" && (width === 340 || width === 1280)) {
        await page.screenshot({ path: info.outputPath(`saved-festival-${width}px.png`) });
      }

      const geometry = await row.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const select = element.querySelector("select");
        const control = select.getBoundingClientRect();
        const hit = document.elementFromPoint(
          control.x + control.width / 2,
          control.y + control.height / 2,
        );
        const fields = [...element.querySelectorAll("strong, a, span, select, button")].map(
          (field) => {
            const box = field.getBoundingClientRect();
            return (
              box.left >= bounds.left &&
              box.right <= bounds.right &&
              (!field.clientWidth || field.scrollWidth <= field.clientWidth + 1)
            );
          },
        );
        return {
          fields,
          pointerReachesSelect: hit === select,
          controlFollowsText:
            control.top >= element.querySelector("span").getBoundingClientRect().bottom,
        };
      });
      // Dates, name, place, budget, attendance and removal.
      expect(geometry.fields).toEqual([true, true, true, true, true, true]);
      expect(geometry.pointerReachesSelect).toBe(true);
      expect(geometry.controlFollowsText).toBe(width <= 454);

      await attendance.click();
      if (await attendance.evaluate((element) => element !== document.activeElement))
        await attendance.focus();
      await attendance.press("Home");
      await attendance.press("ArrowDown");
      await attendance.press("Enter");
      await expect(attendance).toHaveValue("going");
      await page.reload();
      await expect(attendance).toHaveValue("going");
    });
  }
}

import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// Synthetic South has no ticket link, playlist or setlist link.
const paths = ["/festivals/synthetic-south/", "/festivals/synthetic-south/2027/"];

for (const theme of ["light", "dark"]) {
  test(`an unknown ticket state is one readable line in ${theme}`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    for (const path of paths) {
      await page.goto(path);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const state = '.festivalHeader [data-ticket-status="unknown"]';
      await expect(page.locator(state)).toHaveText("Tickets: Availability not verified");
      await expect(page.locator("#playlist-heading, a[href*='setlist.fm']")).toHaveCount(0);
      // axe includes the opacity of the line in the ratio; computed colours alone do not.
      const audit = await new AxeBuilder({ page })
        .include(state)
        .withRules(["color-contrast"])
        .analyze();
      const failures = audit.violations.flatMap(({ nodes }) =>
        nodes.map(({ html, any }) => `${any[0].data.contrastRatio}:1 ${html}`),
      );
      expect.soft(failures, path).toEqual([]);
      // The line was measured, not skipped as undecidable.
      expect.soft(audit.incomplete, path).toEqual([]);
      const measured = [...audit.violations, ...audit.passes].flatMap(({ nodes }) => nodes);
      expect.soft(measured, path).toHaveLength(1);
    }
  });
}

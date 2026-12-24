import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

// Synthetic South has no ticket link, playlist or setlist link.
const pages = [
  { path: "/en/festivals/synthetic-south/", blocks: 3 },
  { path: "/en/festivals/synthetic-south/2027/", blocks: 1 },
];

for (const theme of ["light", "dark"]) {
  test(`unknown ticket, playlist and setlist states stay readable in ${theme}`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);
    for (const { path, blocks } of pages) {
      await page.goto(path);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await expect(page.locator(".actionGrid .disabled")).toHaveCount(blocks);
      // axe includes the opacity of the block in the ratio; computed colours alone do not.
      const audit = await new AxeBuilder({ page })
        .include(".actionGrid .disabled")
        .withRules(["color-contrast"])
        .analyze();
      const failures = audit.violations.flatMap(({ nodes }) =>
        nodes.map(({ html, any }) => `${any[0].data.contrastRatio}:1 ${html}`),
      );
      expect.soft(failures, path).toEqual([]);
      // Both text lines of every block were measured, not skipped as undecidable.
      expect.soft(audit.incomplete, path).toEqual([]);
      const measured = [...audit.violations, ...audit.passes].flatMap(({ nodes }) => nodes);
      expect.soft(measured, path).toHaveLength(blocks * 2);
    }
  });
}

import { expect } from "@playwright/test";

/** Opens the dialog with the filters that have no place in the filter row. */
export async function openFilters(page) {
  await expect(page.locator(".filterBar .search")).toHaveAttribute("data-ready", "true");
  await page.locator('.filterBar > button[aria-haspopup="dialog"]').press("Enter");
  const panel = page.locator(".filterPanel");
  await expect(panel).toBeVisible();
  return panel;
}

export async function closeFilters(page) {
  await page.keyboard.press("Escape");
  await expect(page.locator(".filterPanel")).toBeHidden();
}

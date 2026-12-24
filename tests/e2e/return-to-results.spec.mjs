import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

// More festivals than the first batch of results holds.
const ids = Array.from({ length: 52 }, (_, i) => `return-fixture-${i + 1}`);

test.beforeAll(async () => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  try {
    await db.$transaction([
      db.festival.createMany({
        data: ids.map((id, index) => ({
          id,
          slug: id,
          name: `Return Fixture ${String(index + 1).padStart(2, "0")}`,
          country: "Germany",
          countryCode: "DE",
          officialUrl: "https://festival.example.test/",
          genres: [],
          catalogOrder: 200 + index,
        })),
      }),
      db.festivalEdition.createMany({
        data: ids.map((festivalId) => ({
          festivalId,
          year: 2027,
          recordState: "CURRENT",
          status: "TBA",
          completeness: "TBA",
          ticketStatus: "UNKNOWN",
          sourceUpdatedAt: new Date(),
        })),
      }),
    ]);
  } finally {
    await db.$disconnect();
  }
});

test.afterAll(async () => {
  const db = createPrismaClient();
  try {
    await db.festival.deleteMany({ where: { id: { in: ids } } });
  } finally {
    await db.$disconnect();
  }
});

test("the comparison and the expanded list are kept for a returning visitor", async ({ page }) => {
  // Four routes may have to be compiled first.
  test.slow();
  await page.goto("/en/");
  const search = page.getByRole("textbox", { name: "Search festivals, artists or cities" });
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  const cards = page.locator(".festivalCard");
  const compared = page.locator(".compareHeading button");
  const names = ["Synthetic Fest", "Synthetic West"];
  for (const name of names)
    await page.getByRole("button", { name: `Compare ${name}`, exact: true }).click();
  await expect(cards).toHaveCount(48);
  await page.getByRole("button", { name: /^Show more festivals/ }).click();
  await expect(cards.nth(50)).toBeVisible();
  const shown = await cards.count();
  const late = await cards.nth(50).getByRole("heading").textContent();
  const lateCard = cards.filter({ has: page.getByRole("heading", { name: late, exact: true }) });

  const openLateCard = async () => {
    const link = lateCard.getByRole("link");
    const path = await link.getAttribute("href");
    await link.click();
    await page.waitForURL(`**${path}`);
    await expect(page.getByRole("heading", { level: 1, name: late })).toBeVisible();
  };
  const expectSameResults = async () => {
    await expect(compared).toHaveText(names.map((name) => `${name} ×`));
    await expect(page.locator(".comparisonTable")).toBeVisible();
    await expect(cards).toHaveCount(shown);
    await expect(lateCard).toBeVisible();
  };

  await openLateCard();
  await page.goBack();
  await expectSameResults();

  await page
    .locator(".comparisonTable")
    .getByRole("link", { name: "Synthetic West", exact: true })
    .click();
  await page.waitForURL("**/festivals/synthetic-west/2027/");
  await page.goBack();
  await expectSameResults();

  // The site header leads to the same page without the language prefix.
  await openLateCard();
  await page.getByRole("banner").getByRole("link", { name: "Festivals", exact: true }).click();
  await expectSameResults();

  await search.fill(late);
  await expect(cards).toHaveCount(1);
  await search.fill("");
  await expect(cards).toHaveCount(48);
  await expect(compared).toHaveCount(2);
});

test("a festival opens at its top at once and Back returns to the same card", async ({ page }) => {
  test.slow();
  await page.goto("/en/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  // Smooth scrolling is on: with reduced motion this test would prove nothing.
  await expect(page.locator("html")).toHaveCSS("scroll-behavior", "smooth");
  const cards = page.locator(".festivalCard");
  await page.getByRole("button", { name: /^Show more festivals/ }).click();
  await expect(cards.nth(50)).toBeVisible();
  const late = await cards.nth(50).getByRole("heading").textContent();
  const lateCard = cards.filter({ has: page.getByRole("heading", { name: late, exact: true }) });
  // The page still glides to the new cards here, so the position is read at the click.
  await page.evaluate(() => {
    const read = () => (window.leftAt = window.scrollY);
    addEventListener("click", read, { capture: true, once: true });
  });

  await lateCard.getByRole("link").click();
  // Read in the first frame that shows the new page, before a scroll animation could finish.
  const opened = await page.waitForFunction(
    (name) => document.querySelector("h1")?.textContent === name && { top: window.scrollY },
    late,
  );
  expect((await opened.jsonValue()).top).toBeLessThan(5);
  const left = await page.evaluate(() => window.leftAt);
  expect(left).toBeGreaterThan(1000);
  await page.goBack();
  await expect(lateCard).toBeInViewport();
  await expect
    .poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - left))
    .toBeLessThan(5);
});

test("clearing local data in the planner also removes the kept results", async ({ page }) => {
  test.slow();
  await page.goto("/en/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  const cards = page.locator(".festivalCard");
  await page
    .getByRole("textbox", { name: "Search festivals, artists or cities" })
    .fill("Return Fixture");
  await page
    .getByRole("button", { name: /^Compare Return Fixture/ })
    .first()
    .click();
  await page.getByRole("button", { name: "Show more festivals (4)" }).click();
  await expect(cards).toHaveCount(52);
  const stored = () => page.evaluate(() => JSON.stringify({ ...sessionStorage }));
  await expect.poll(stored).toContain("Return Fixture");

  await page.goto("/en/planner/");
  await page.getByRole("button", { name: "Clear local data", exact: true }).click();
  await page.getByRole("button", { name: "Reset local plan", exact: true }).click();
  await expect(page.getByText("Local plan reset.")).toBeVisible();
  expect(await stored()).not.toMatch(/return.fixture/i);

  await page.goto("/en/");
  await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
  await expect(cards).toHaveCount(48);
  await expect(page.locator(".compareHeading")).toHaveCount(0);
});

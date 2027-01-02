import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";

test("curated guides have one address in every language and display editions with published dates", async ({
  request,
  page,
}) => {
  const databaseUrl = new URL(process.env.DATABASE_URL);
  if (
    !["localhost", "127.0.0.1"].includes(databaseUrl.hostname) ||
    !/(?:test|integration)/i.test(databaseUrl.pathname)
  ) {
    throw new Error("A loopback disposable DATABASE_URL is required");
  }
  const db = createPrismaClient();
  let proof;
  try {
    const edition = await db.festivalEdition.findFirstOrThrow({
      where: { festival: { slug: "synthetic-fest" }, year: 2027 },
      select: { id: true },
    });
    proof = await db.editionProvenance.create({
      data: {
        editionId: edition.id,
        field: "dates",
        url: "https://festival.example.test/date",
        note: "Synthetic date fixture",
        checkedAt: new Date(),
      },
      select: { id: true },
    });
    for (const topic of ["germany", "multi-day"]) {
      const titles = [];
      for (const language of ["en", "de", "ru"]) {
        const response = await request.get(`/guides/${topic}/`, {
          headers: { "user-agent": "Twitterbot/1.0", "accept-language": language },
        });
        expect(response.status()).toBe(200);
        const html = await response.text();
        expect(html).toContain(`<html lang="${language}"`);
        expect(html).toContain(`rel="canonical" href="https://loudweekend.eu/guides/${topic}/"`);
        expect(html).not.toMatch(/hreflang/i);
        expect(html).toContain('href="/festivals/synthetic-fest/2027/">Synthetic Fest</a>');
        // The Austrian edition has the same dates and no stored date evidence.
        expect(html.includes("Synthetic Alpine")).toBe(topic === "multi-day");
        titles.push(html.match(/<title>([^<]*)<\/title>/)?.[1]);
      }
      expect(new Set(titles).size).toBe(3);
    }
    const sitemap = await (await request.get("/sitemap.xml")).text();
    for (const topic of ["germany", "multi-day"])
      expect(sitemap).toContain(`<loc>https://loudweekend.eu/guides/${topic}/</loc>`);
    expect((await request.get("/guides/unrecognized/")).status()).toBe(404);
    await page.setViewportSize({ width: 320, height: 700 });
    await chooseLanguage(page, "ru");
    await page.goto("/");
    await page
      .getByRole("navigation", { name: "Гиды по фестивалям" })
      .getByRole("link", { name: "Как спланировать многодневный фестиваль" })
      .click();
    await expect(page).toHaveURL(/\/guides\/multi-day\/$/);
    await expect(
      page.getByRole("heading", { level: 1, name: "Как спланировать многодневный фестиваль" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Synthetic Fest" })).toHaveAttribute(
      "href",
      "/festivals/synthetic-fest/2027/",
    );
    const originalUrl = page.url();
    await page.getByLabel("Язык", { exact: true }).selectOption("de");
    await expect(
      page.getByRole("heading", { level: 1, name: "Ein mehrtägiges Festival planen" }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Synthetic Fest" })).toHaveAttribute(
      "href",
      "/festivals/synthetic-fest/2027/",
    );
    expect(page.url()).toBe(originalUrl);
    await expect(page.getByRole("link", { name: "Zum Festivalkatalog" })).toHaveAttribute(
      "href",
      "/",
    );
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(320);
    const editionLink = page.getByRole("link", { name: "Synthetic Fest", exact: true });
    await editionLink.focus();
    await expect(editionLink).toBeFocused();
    await page.evaluate(() => {
      window.__editionSourceDocument = true;
    });
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/festivals\/synthetic-fest\/2027\/$/);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    expect(await page.evaluate(() => window.__editionSourceDocument)).toBeUndefined();
    // Exact edition navigation replaces the document rather than retaining streamed metadata.
    // Wait for exactly one canonical, not merely the presence of the desired link.
    await expect
      .poll(() =>
        page
          .locator('link[rel="canonical"]')
          .evaluateAll((links) => links.map((link) => link.href)),
      )
      .toEqual(["https://loudweekend.eu/festivals/synthetic-fest/2027/"]);
  } finally {
    if (proof) await db.editionProvenance.delete({ where: { id: proof.id } });
    await db.$disconnect();
  }
});

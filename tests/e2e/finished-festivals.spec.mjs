import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "finished-yesterday";
const daysAgo = (days) => new Date(new Date().setUTCHours(0, 0, 0, 0) - days * 86_400_000);

test.beforeAll(async () => {
  await db.festival.deleteMany({ where: { slug } });
  await db.festival.create({
    data: {
      slug,
      name: "Finished Yesterday",
      country: "Testland",
      countryCode: "DE",
      officialUrl: "https://festival.example.test/",
      genres: [],
      editions: {
        create: {
          year: 2027,
          recordState: "CURRENT",
          status: "CONFIRMED",
          ticketStatus: "UNKNOWN",
          completeness: "COMPLETE",
          sourceUpdatedAt: new Date(),
          startDate: daysAgo(3),
          endDate: daysAgo(1),
        },
      },
    },
  });
});

test.afterAll(async () => {
  await db.festival.deleteMany({ where: { slug } });
  await db.$disconnect();
});

test("the server's date puts a finished festival last", async ({ page }) => {
  await page.goto("/en/");
  await expect(page.getByRole("combobox", { name: "Sort festivals" })).toBeEnabled();
  const last = page.locator(".festivalCard").last();
  await expect(last.getByRole("heading")).toHaveText("Finished Yesterday");
  await expect(last.locator(".status")).toHaveText("Ended");
});

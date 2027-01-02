import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../support/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
const slug = "browser-sale-start-fixture";
const year = 2027;
const officialUrl = "https://www.sale.example.test/";
const sourceUrl = officialUrl + "tickets";
const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const opensOn = inDays(30);
const paths = [`/festivals/${slug}/`, `/festivals/${slug}/${year}/`];

let festivalId;
let editionId;
test.beforeAll(async () => {
  const { id, editions } = await db.festival.create({
    data: {
      slug,
      name: "Sale Fixture",
      country: "France",
      countryCode: "FR",
      city: "Fixture City",
      genres: [],
      officialUrl,
      catalogOrder: 9001,
      editions: {
        create: {
          year,
          status: "TBA",
          ticketStatus: "NOT_ON_SALE",
          ticketsUrl: sourceUrl,
          recordState: "CURRENT",
          completeness: "TBA",
          sourceUpdatedAt: new Date("2026-10-01T00:00:00Z"),
        },
      },
    },
    include: { editions: true },
  });
  festivalId = id;
  editionId = editions[0].id;
  await db.editionSaleStart.create({
    data: {
      editionId,
      editionYear: year,
      city: "Fixture City",
      countryCode: "FR",
      organizerHost: "sale.example.test",
      sourceUrl,
      checkedOn: new Date("2026-12-27"),
      opensOn: new Date(opensOn),
      opensAt: "12:00",
    },
  });
});
test.afterAll(async () => {
  if (festivalId) await db.festival.delete({ where: { id: festivalId } });
  await db.$disconnect();
});

for (const [lang, [opens, local]] of Object.entries({
  en: ["Ticket sale starts on", "local time"],
  de: ["Der Vorverkauf startet am", "Ortszeit"],
  ru: ["Начало продажи билетов:", "местное время"],
}))
  test(`${lang} names the announced start of the sale and its source`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await chooseLanguage(page, lang);
    for (const path of paths) {
      await page.goto(path);
      const line = page.locator(".ticketSaleStart");
      await expect(line).toContainText(opens);
      await expect(line).toContainText(`12:00 (${local})`);
      await expect(line.locator("time").first()).toHaveAttribute("datetime", `${opensOn}T12:00`);
      await expect(line.locator(`a[href="${sourceUrl}"]`)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        320,
      );
    }
  });

test("the start of the sale disappears once its day has passed or the sale is open", async ({
  page,
}) => {
  const shown = async (count) => {
    for (const path of paths) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toContainText("Sale Fixture");
      await expect(page.locator(".ticketSaleStart")).toHaveCount(count);
    }
  };
  const store = (opens) =>
    db.editionSaleStart.update({ where: { editionId }, data: { opensOn: new Date(opens) } });
  await shown(1);
  await store(inDays(-1));
  await shown(0);
  await store(opensOn);
  await db.festivalEdition.update({
    where: { id: editionId },
    data: { ticketStatus: "AVAILABLE" },
  });
  await shown(0);
});

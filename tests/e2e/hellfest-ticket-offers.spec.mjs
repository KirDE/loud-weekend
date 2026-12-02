import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { stageHellfestOffers } from "../../lib/ingestion/ticket-offer-proposal-store.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
const db = createPrismaClient();
let festivalId;
let editionId;
let userId;
const email = "browser-tier-admin@example.test";
const html = readFileSync(
  new URL("../fixtures/hellfest/offer-cards.html", import.meta.url),
  "utf8",
);
const resaleUrl = "https://tickets.hellfest.fr/en/resale.html";
const labels = {
  en: [
    "Load latest proposal",
    "Approve categories and resale link",
    "Approved",
    "Sold out",
    "Not on sale yet",
    "Fees: unknown",
    "Official resale information",
  ],
  de: [
    "Aktuellen Vorschlag laden",
    "Kategorien und Weiterverkaufslink freigeben",
    "Freigegeben",
    "Ausverkauft",
    "Noch nicht im Verkauf",
    "Gebühren: unbekannt",
    "Offizielle Informationen zum Weiterverkauf",
  ],
  ru: [
    "Загрузить свежий снимок",
    "Одобрить категории и ссылку на перепродажу",
    "Одобрено",
    "Распродано",
    "Продажи ещё не открыты",
    "Комиссии неизвестны",
    "Официальная информация о перепродаже",
  ],
};
test.beforeAll(async () => {
  // Never overwrite another suite's Hellfest or account fixtures.
  expect(await db.festival.count({ where: { slug: "hellfest" } })).toBe(0);
  expect(await db.user.count({ where: { email } })).toBe(0);
  const festival = await db.festival.create({
    data: {
      slug: "hellfest",
      name: "Synthetic Hellfest",
      country: "France",
      countryCode: "FR",
      officialUrl: "https://hellfest.fr/",
      genres: [],
    },
  });
  festivalId = festival.id;
  const edition = await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2027,
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      recordState: "CURRENT",
      completeness: "COMPLETE",
      sourceUpdatedAt: new Date(),
    },
  });
  editionId = edition.id;
  await db.festivalEdition.create({
    data: {
      festivalId,
      year: 2026,
      status: "CONFIRMED",
      ticketStatus: "UNKNOWN",
      recordState: "ARCHIVED",
      snapshotAt: new Date("2026-10-10T08:00:00Z"),
      completeness: "COMPLETE",
      sourceUpdatedAt: new Date(),
    },
  });
  const observedAt = new Date().toISOString();
  await stageHellfestOffers(db, {
    editionId,
    html,
    finalUrl: "https://hellfest.fr/",
    status: 200,
    observedAt,
    resaleDocuments: {
      observedAt,
      office: {
        status: 200,
        finalUrl: "https://tickets.hellfest.fr/en/index.html",
        html: readFileSync(
          new URL("../fixtures/hellfest/resale-office.html", import.meta.url),
          "utf8",
        ),
      },
      resale: {
        status: 200,
        finalUrl: resaleUrl,
        html: readFileSync(
          new URL("../fixtures/hellfest/resale-info.html", import.meta.url),
          "utf8",
        ),
      },
    },
  });
});
test.afterAll(async () => {
  try {
    if (festivalId) await db.festival.delete({ where: { id: festivalId } });
    if (userId) {
      // Audit is append-only and restricts actor deletion. Retain that synthetic
      // identity, revoke its sessions/role and free the allowlisted retry email.
      await db.$transaction(async (tx) => {
        await tx.session.deleteMany({ where: { userId } });
        if (await tx.adminAuditEntry.count({ where: { actorId: userId } })) {
          await tx.user.update({
            where: { id: userId },
            data: { role: "USER", email: `retired-tier-${randomUUID()}@example.test` },
          });
        } else {
          await tx.user.delete({ where: { id: userId } });
        }
      });
    }
  } finally {
    await db.$disconnect();
  }
});

async function noOverflow(page) {
  const sizes = await page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(sizes.document, JSON.stringify(sizes)).toBeLessThanOrEqual(sizes.viewport);
  expect(sizes.body, JSON.stringify(sizes)).toBeLessThanOrEqual(sizes.viewport);
}

test("real session review publishes independent tiers and resale information; EN/DE/RU desktop and mobile", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.goto("/en/festivals/hellfest/");
  await expect(page.getByRole("heading", { level: 1, name: "Synthetic Hellfest" })).toBeVisible();
  await expect(page.locator(".ticketOfferSection")).toHaveCount(0);
  await page.goto("/festivals/hellfest/2027/");
  await expect(
    page.getByRole("heading", { level: 1, name: "Synthetic Hellfest 2027" }),
  ).toBeVisible();
  await expect(page.locator(".ticketOfferSection")).toHaveCount(0);
  expect((await page.request.get(`/api/admin/ticket-offers/editions/${editionId}`)).status()).toBe(
    403,
  );
  expect(
    (
      await page.request.post("/api/auth/register", {
        data: { email, password: "synthetic browser password 2027" },
      })
    ).status(),
  ).toBe(201);
  userId = (await db.user.findUniqueOrThrow({ where: { email } })).id;
  await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
  await page.goto("/admin");
  const queue = page.locator(".ticketOfferReview");
  await expect(queue).toBeVisible();
  for (const locale of ["en", "de", "ru"]) {
    await page.locator(".adminLanguage select").selectOption(locale);
    await queue.getByRole("button", { name: labels[locale][0], exact: true }).click();
    await expect(queue.locator("[data-tier-kind=full_pass]")).toContainText(labels[locale][3]);
    await expect(queue.locator("[data-tier-kind=day_pass]")).toContainText(labels[locale][4]);
    await expect(queue.getByRole("button", { name: labels[locale][1], exact: true })).toBeVisible();
    await queue.locator("summary").click();
    await expect(queue.locator("code")).toHaveText(/^[a-f0-9]{64}$/);
    for (const width of [1280, 320, 375, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await noOverflow(page);
    }
    await queue.screenshot({ path: testInfo.outputPath(`review-${locale}-390.png`) });
    await queue.locator("summary").click();
  }
  await queue.getByRole("button", { name: labels.ru[1], exact: true }).click();
  await expect(queue.getByText(labels.ru[2], { exact: true })).toBeVisible();
  await page.reload();
  await queue.getByRole("button", { name: labels.ru[0], exact: true }).click();
  await expect(queue.getByText(labels.ru[2], { exact: true })).toBeVisible();
  expect(await db.ticketOfferReviewDecision.count({ where: { snapshot: { editionId } } })).toBe(1);
  expect(
    (await db.festivalEdition.findUniqueOrThrow({ where: { id: editionId } })).ticketStatus,
  ).toBe("UNKNOWN");
  for (const locale of ["en", "de", "ru"]) {
    await page.goto(`/${locale}/festivals/hellfest/`);
    // Saved UI language intentionally wins over the URL after hydration.
    // Exercise the real picker rather than racing the server-rendered locale.
    const picker = page.locator(".languagePicker select");
    await expect
      .poll(() =>
        picker.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps"))),
      )
      .toBe(true);
    await picker.selectOption(locale);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    const offers = page.locator(".ticketOfferSection");
    await expect(offers.locator("[data-tier-kind=full_pass]")).toContainText(labels[locale][3]);
    await expect(offers.locator("[data-tier-kind=day_pass]")).toContainText(labels[locale][4]);
    await expect(offers).toContainText(labels[locale][5]);
    await expect(offers.locator('a[href="https://hellfest.fr/"]')).toBeVisible();
    await expect(
      offers.getByRole("link", { name: labels[locale][6], exact: true }),
    ).toHaveAttribute("href", resaleUrl);
    await expect(offers.locator("button")).toHaveCount(0);
    for (const width of [1280, 320, 375, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await noOverflow(page);
    }
    await offers.screenshot({ path: testInfo.outputPath(`public-${locale}-390.png`) });
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto("/festivals/hellfest/2027/");
    await expect(
      page.getByRole("heading", { level: 1, name: "Synthetic Hellfest 2027" }),
    ).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(offers.locator("[data-tier-kind=full_pass]")).toContainText(labels[locale][3]);
    await expect(offers.locator("[data-tier-kind=day_pass]")).toContainText(labels[locale][4]);
    await expect(offers).toContainText(labels[locale][5]);
    await expect(offers.locator('a[href="https://hellfest.fr/"]')).toBeVisible();
    await expect(
      offers.getByRole("link", { name: labels[locale][6], exact: true }),
    ).toHaveAttribute("href", resaleUrl);
    await expect(offers.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d\d-\d\dT/);
    await noOverflow(page);
  }
  await page.goto("/festivals/hellfest/2026/");
  await expect(
    page.getByRole("heading", { level: 1, name: "Synthetic Hellfest 2026" }),
  ).toBeVisible();
  await expect(page.locator(".ticketOfferSection")).toHaveCount(0);
});

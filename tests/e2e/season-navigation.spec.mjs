import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";
import { chooseLanguage } from "../support/browser-language.mjs";

const copy = {
  en: {
    nav: "Festival seasons",
    heading: "2028 festival editions",
    noArtists: "No current acts listed",
    editionCalendar: "Download edition calendar (.ics)",
  },
  de: {
    nav: "Festivalsaisons",
    heading: "Festivalausgaben 2028",
    noArtists: "Derzeit keine Acts gelistet",
    editionCalendar: "Ausgabekalender herunterladen (.ics)",
  },
  ru: {
    nav: "Фестивальные сезоны",
    heading: "Выпуски фестивалей 2028 года",
    noArtists: "Артисты не указаны",
    editionCalendar: "Скачать календарь выпуска (.ics)",
  },
};

const seasons = [2025, 2026, 2028, 2029];

// An aborted run leaves its editions behind, and the next run cannot create them again.
const removeSeasons = (db) =>
  db.festivalEdition.deleteMany({
    where: { festival: { slug: "synthetic-fest" }, year: { in: seasons } },
  });

test("season navigation and local attendance use verified editions without replacing the 2027 plan", async ({
  browser,
  request,
}) => {
  // One pass opens every season page in three languages, and the test server compiles them first.
  test.slow();
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  try {
    await removeSeasons(db);
    const current = await db.festival.findUniqueOrThrow({ where: { slug: "synthetic-fest" } });
    for (const year of seasons) {
      const archived = year < 2027;
      await db.festivalEdition.create({
        data: {
          festivalId: current.id,
          year,
          status: "TBA",
          ticketStatus: "UNKNOWN",
          startDate: new Date(`${year}-07-03T00:00:00.000Z`),
          endDate: new Date(`${year}-07-05T00:00:00.000Z`),
          recordState: archived ? "ARCHIVED" : "TRACKING",
          completeness: "TBA",
          sourceUpdatedAt: new Date(),
          snapshotAt: year === 2026 ? new Date("2026-11-01") : null,
          provenance:
            year === 2028 || archived
              ? {
                  create: (archived ? ["startDate", "endDate"] : ["edition", "startDate"]).map(
                    (field) => ({
                      field,
                      url: `https://festival.example.test/${year}`,
                      note: "Synthetic reviewed edition evidence",
                      checkedAt: new Date(),
                    }),
                  ),
                }
              : undefined,
        },
      });
    }
    for (const language of ["en", "de", "ru"]) {
      const headers = { "user-agent": "Twitterbot/1.0", "accept-language": language };
      const response = await request.get("/festivals/synthetic-fest/2025/", { headers });
      expect(response.status()).toBe(404);
      const html = await response.text();
      expect(html).not.toContain("Synthetic Fest 2025");
      expect(html).not.toContain(`/api/social/${language}/festivals/synthetic-fest/2025/`);
      const unknown = await request.get("/festivals/synthetic-fest/2029/", { headers });
      expect(unknown.status()).toBe(404);
    }
    const unpublishedSitemap = await (await request.get("/sitemap.xml")).text();
    expect(unpublishedSitemap).not.toContain("/festivals/synthetic-fest/2025/");

    for (const [lang, t] of Object.entries(copy)) {
      const context = await browser.newContext({
        viewport: { width: lang === "de" ? 390 : 320, height: 720 },
      });
      try {
        const page = await context.newPage();
        const planKey = "festival-radar-planner-v1";
        await page.addInitScript(
          ({ planKey }) => {
            if (!localStorage.getItem(planKey)) {
              localStorage.setItem(
                planKey,
                JSON.stringify({
                  favoriteFestivals: ["synthetic-fest"],
                  attendance: { "synthetic-fest": "going" },
                }),
              );
            }
          },
          { planKey },
        );
        await chooseLanguage(page, lang);
        await page.goto("/");
        const readPlan = () =>
          page.evaluate((key) => JSON.parse(localStorage.getItem(key)), planKey);
        const remoteMutations = [];
        page.on("request", (event) => {
          if (
            new URL(event.url()).pathname.startsWith("/api/") &&
            !["GET", "HEAD", "OPTIONS"].includes(event.method())
          )
            remoteMutations.push(event.url());
        });
        const select = (year) =>
          page.getByRole("combobox", { name: new RegExp(`Synthetic Fest ${year}$`) });
        const calendar = page.locator("a[download$='-plan.ics']");
        const nav = page.getByRole("navigation", { name: t.nav });
        await expect(nav.getByRole("link")).toHaveText(["2028", "2027", "2026"]);
        await page.goto("/planner/");
        await expect(nav.getByRole("link")).toHaveText(["2028", "2027", "2026"]);
        await nav.getByRole("link", { name: "2028", exact: true }).click();
        // The test server compiles the season route on its first navigation.
        await expect(page).toHaveURL(/\/editions\/2028\/$/, { timeout: 15_000 });
        await expect(page.getByRole("heading", { level: 1, name: t.heading })).toBeVisible();
        await expect(nav.getByRole("link", { name: "2028" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        await expect(
          page.getByRole("article").filter({ hasText: "Synthetic Fest 2028" }),
        ).toContainText(t.noArtists);
        await expect(page.getByText("Synthetic Alpine 2028")).toHaveCount(0);
        await expect(select(2028)).toHaveValue("");
        await select(2028).selectOption("maybe");
        await expect(calendar).toHaveAttribute("download", "loud-weekend-2028-plan.ics");
        await expect
          .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          .toBe(true);
        await nav.getByRole("link", { name: "2026" }).click();
        await expect(page.getByText("Synthetic Fest 2026", { exact: true })).toBeVisible();
        await expect(select(2026)).toHaveValue("");
        await select(2026).selectOption("going");
        await expect(calendar).toHaveAttribute("download", "loud-weekend-2026-plan.ics");
        const [download] = await Promise.all([page.waitForEvent("download"), calendar.click()]);
        expect(download.suggestedFilename()).toBe("loud-weekend-2026-plan.ics");
        const stream = await download.createReadStream();
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const ics = Buffer.concat(chunks).toString("utf8");
        expect(ics).toContain("UID:synthetic-fest-2026@festival-radar");
        expect(ics).toContain("DTSTART;VALUE=DATE:20260703");
        expect(ics).toContain("DTEND;VALUE=DATE:20260706");
        expect(ics).not.toContain("synthetic-fest-2028");
        await select(2026).selectOption("not-going");
        await expect(calendar).toHaveCount(0);
        await page.reload();
        await expect(select(2026)).toHaveValue("not-going");
        await nav.getByRole("link", { name: "2027" }).click();
        await expect(page.getByText("Synthetic Alpine 2027")).toBeVisible();
        await expect(select(2027)).toHaveValue("going");
        expect((await readPlan()).seasonAttendance).toEqual({
          "2026:synthetic-fest": "not-going",
          "2028:synthetic-fest": "maybe",
        });
        expect(remoteMutations).toEqual([]);
        expect((await readPlan()).attendance).toEqual({ "synthetic-fest": "going" });
        expect((await readPlan()).favoriteFestivals).toEqual(["synthetic-fest"]);
        const editionResponse = await page.goto("/festivals/synthetic-fest/2026/");
        expect(editionResponse.status()).toBe(200);
        await expect(page.locator("html")).toHaveAttribute("lang", lang);
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
          "href",
          "https://loudweekend.eu/festivals/synthetic-fest/2026/",
        );
        const editionCalendar = page.getByRole("link", { name: t.editionCalendar });
        const [editionDownload] = await Promise.all([
          page.waitForEvent("download"),
          editionCalendar.click({ timeout: 10_000 }),
        ]);
        expect(editionDownload.suggestedFilename()).toBe("synthetic-fest-2026.ics");
        const editionHref = await editionCalendar.getAttribute("href");
        const editionIcs = decodeURIComponent(editionHref.split(",")[1]);
        expect(editionIcs).toContain("UID:synthetic-fest-2026@festival-radar");
        expect(editionIcs).toContain("DTSTART;VALUE=DATE:20260703");
        expect(editionIcs).not.toContain("20270703");
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto("/festivals/synthetic-fest/2028/");
        await expect(page.locator("html")).toHaveAttribute("lang", lang);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          1280,
        );
        await expect(
          page.getByRole("heading", { name: "Synthetic Fest 2028", exact: true }),
        ).toBeVisible();
        await expect(editionCalendar).toHaveAttribute("download", "synthetic-fest-2028.ics");
        await page
          .getByRole("link")
          .filter({ hasText: /^←.*2028/ })
          .click();
        await expect(page).toHaveURL(/\/editions\/2028\/$/);
        await expect(page.getByRole("heading", { level: 1, name: t.heading })).toBeVisible();
        expect((await request.get("/festivals/synthetic-fest/02028/")).status()).toBe(404);
        expect((await request.get("/fr/festivals/synthetic-fest/2028/")).status()).toBe(404);
        if (lang === "en") {
          await page.goto("/planner/");
          await page.getByRole("button", { name: "Clear local data" }).click();
          await page.getByRole("button", { name: "Reset local plan" }).click();
          await expect.poll(async () => (await readPlan()).seasonAttendance).toBeUndefined();
          await page.getByRole("button", { name: "Undo local reset" }).click();
          await expect
            .poll(async () => (await readPlan()).seasonAttendance)
            .toEqual({
              "2026:synthetic-fest": "not-going",
              "2028:synthetic-fest": "maybe",
            });
        }
      } finally {
        await context.close();
      }

      const response = await request.get("/editions/2028/", {
        headers: { "user-agent": "Twitterbot/1.0", "accept-language": lang },
      });
      expect(response.status()).toBe(200);
      const html = await response.text();
      expect(html).toContain(`<html lang="${lang}"`);
      expect(html).toContain(t.heading);
      expect(html).toContain(`rel="canonical" href="https://loudweekend.eu/editions/2028/"`);
      expect(html).not.toMatch(/hreflang/i);
    }

    for (const path of [
      "/editions/2029/",
      "/editions/02027/",
      "/editions/2e3/",
      "/editions/future/",
      "/fr/editions/2027/",
    ]) {
      expect(
        (await request.get(path, { headers: { "user-agent": "Twitterbot/1.0" } })).status(),
        path,
      ).toBe(404);
    }
    const sitemap = await request.get("/sitemap.xml");
    expect(sitemap.ok()).toBe(true);
    const xml = await sitemap.text();
    expect(xml).toContain("https://loudweekend.eu/editions/2028/");
    expect(xml).not.toContain("/editions/2029/");
  } finally {
    await removeSeasons(db);
    await db.$disconnect();
  }
});

test("account sync restores only verified season attendance and never links its document publicly", async ({
  browser,
  baseURL,
}) => {
  // Compiling the account, planner and season routes can use up the default minute.
  test.slow();
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const first = await browser.newContext({ viewport: { width: 320, height: 720 } });
  const second = await browser.newContext({ viewport: { width: 320, height: 720 } });
  const email = `season-attendance-${Date.now()}@example.test`;
  const password = "synthetic-season-password";
  try {
    await removeSeasons(db);
    const festival = await db.festival.findUniqueOrThrow({
      where: { slug: "synthetic-fest" },
      select: { id: true, officialUrl: true },
    });
    const edition = await db.festivalEdition.create({
      data: {
        festivalId: festival.id,
        year: 2028,
        status: "TBA",
        ticketStatus: "UNKNOWN",
        recordState: "TRACKING",
        completeness: "TBA",
        sourceUpdatedAt: new Date(),
        provenance: {
          create: {
            field: "edition",
            url: festival.officialUrl,
            note: "Synthetic reviewed announcement",
            checkedAt: new Date(),
          },
        },
      },
    });
    expect(
      (
        await first.request.post("/api/auth/register/", {
          headers: { origin: baseURL },
          data: { email, password },
        })
      ).status(),
    ).toBe(201);
    expect(
      (
        await second.request.post("/api/auth/login/", {
          headers: { origin: baseURL },
          data: { email, password },
        })
      ).ok(),
    ).toBe(true);

    const key = "2028:synthetic-fest";
    const plan = await first.newPage();
    await plan.goto("/editions/2028/");
    await plan.getByRole("combobox", { name: /Synthetic Fest 2028$/ }).selectOption("maybe");
    await plan.goto("/planner/");
    const sync = plan.locator(".accountSync");
    const endpoint = "/api/sync/season-attendance/";
    expect((await (await first.request.get(endpoint)).json()).document).toBeNull();
    await sync.getByRole("button", { name: "Merge this device into my account" }).click();
    await expect(sync.getByText("Everything is synchronized.", { exact: true })).toBeVisible();

    const response = await second.request.get(endpoint);
    expect(response.headers()["cache-control"]).toContain("private, no-store");
    const { document } = await response.json();
    expect(document.payload).toEqual({ seasonAttendance: { [key]: "maybe" } });
    const authenticated = await second.request.get("/api/auth/me/");
    const { user } = await authenticated.json();
    const put = (seasonAttendance, accountId = user.id) =>
      second.request.put(endpoint, {
        headers: { origin: baseURL },
        data: { accountId, revision: document.revision, payload: { seasonAttendance } },
      });
    expect((await put({ "2099:synthetic-fest": "going" })).status()).toBe(400);
    expect((await put({ "2027:synthetic-fest": "going" })).status()).toBe(400);
    expect((await put({ [key]: "going" }, "different-account")).status()).toBe(409);
    expect((await (await second.request.get("/api/sync/plans/")).json()).document.payload).toEqual({
      attendance: {},
    });

    const share = await first.request.post("/api/share/", {
      headers: { origin: baseURL, "X-Sync-Account": user.id },
      data: { documentId: document.id, consent: "festival-attendance-v2" },
    });
    expect(share.status()).toBe(404);
    expect(await share.json()).toEqual({ error: "Document not found." });
    const corruptShare = await db.shareLink.create({
      data: { slug: `synthetic-${edition.id}`, userId: user.id, documentId: document.id },
    });
    for (const route of ["/api/share/", "/share/"]) {
      expect((await first.request.get(`${route}${corruptShare.slug}/`)).status()).toBe(404);
    }

    const restored = await second.newPage();
    await restored.goto("/planner/");
    await restored.getByRole("button", { name: "Use account data on this device" }).click();
    await expect(restored.getByText("Everything is synchronized.", { exact: true })).toBeVisible();
    await restored.goto("/editions/2028/");
    const attendance = restored.getByRole("combobox", { name: /Synthetic Fest 2028$/ });
    await expect(attendance).toHaveValue("maybe");
    await attendance.selectOption("");
    await restored.goto("/planner/");
    await restored.getByRole("button", { name: "Sync now" }).click();
    await expect(restored.getByText("Everything is synchronized.", { exact: true })).toBeVisible();
    const cleared = await (await second.request.get(endpoint)).json();
    expect(cleared.document.payload).toEqual({ seasonAttendance: {} });
    await plan.reload();
    await sync.getByRole("button", { name: "Use account data on this device" }).click();
    await expect(sync.getByText("Everything is synchronized.", { exact: true })).toBeVisible();
    await plan.goto("/editions/2028/");
    await expect(plan.getByRole("combobox", { name: /Synthetic Fest 2028$/ })).toHaveValue("");
    await plan.getByRole("combobox", { name: /Synthetic Fest 2028$/ }).selectOption("going");
    await plan.goto("/planner/");
    await expect(sync.getByRole("button", { name: "Sync now" })).toBeVisible();
    const favorite = (await (await second.request.get("/api/sync/favorites/")).json()).document;
    expect(
      (
        await second.request.put("/api/sync/favorites/", {
          headers: { origin: baseURL },
          data: { revision: favorite.revision, payload: { favoriteFestivals: ["synthetic-fest"] } },
        })
      ).ok(),
    ).toBe(true);
    await sync.getByRole("button", { name: "Sync now" }).click();
    await expect(sync.getByRole("alert")).toContainText("A newer version exists");
    await sync.getByRole("button", { name: "Use other device" }).click();
    await plan.goto("/editions/2028/");
    await expect(plan.getByRole("combobox", { name: /Synthetic Fest 2028$/ })).toHaveValue("going");
    expect((await (await second.request.get(endpoint)).json()).document.payload).toEqual({
      seasonAttendance: {},
    });
  } finally {
    await Promise.all([first.close(), second.close()]);
    await db.user.deleteMany({ where: { email } });
    await removeSeasons(db);
    await db.$disconnect();
  }
});

test("exact current edition ticket actions remain localized and keyboard accessible", async ({
  browser,
}) => {
  requireLocalDisposableDatabase(process.env.DATABASE_URL);
  const db = createPrismaClient();
  const before = await db.festivalEdition.findFirstOrThrow({
    where: { festival: { slug: "synthetic-fest" }, year: 2027 },
    select: { id: true, ticketStatus: true, ticketsUrl: true },
  });
  try {
    await db.festivalEdition.update({
      where: { id: before.id },
      data: { ticketStatus: "LOW", ticketsUrl: "https://festival.example.test/tickets" },
    });
    for (const lang of ["en", "de", "ru"]) {
      for (const width of [320, 1280]) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        try {
          await context.route("**/*", (route) =>
            ["GET", "HEAD"].includes(route.request().method()) ? route.continue() : route.abort(),
          );
          const page = await context.newPage();
          await chooseLanguage(page, lang);
          const response = await page.goto("/festivals/synthetic-fest/2027/");
          expect(response.status()).toBe(200);
          await expect(page.locator("html")).toHaveAttribute("lang", lang);
          const ticket = page.locator('a[data-ticket-status="low"]');
          await expect(ticket).toBeVisible();
          await expect(ticket).toHaveAttribute("href", "https://festival.example.test/tickets");
          await expect(ticket).toHaveAttribute("rel", "noreferrer");
          await ticket.focus();
          await expect(ticket).toBeFocused();
          await expect
            .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
            .toBe(true);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await db.festivalEdition.update({
      where: { id: before.id },
      data: { ticketStatus: before.ticketStatus, ticketsUrl: before.ticketsUrl },
    });
    await db.$disconnect();
  }
});

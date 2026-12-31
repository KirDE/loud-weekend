import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../lib/prisma-client.mjs";
import { chooseLanguage } from "../support/browser-language.mjs";
import { contrastRatio, focusFrameContrast, textContrast } from "../support/contrast.mjs";
import { requireLocalDisposableDatabase } from "../support/disposable-db.ts";

requireLocalDisposableDatabase(process.env.DATABASE_URL);
test.use({ serviceWorkers: "block" });

const db = createPrismaClient();
const edition = { year: 2027, festival: { slug: "synthetic-alpine" } };
const removeTimetable = () => db.timetablePerformance.deleteMany({ where: { edition } });

test.beforeAll(async () => {
  await removeTimetable();
  const { id: editionId } = await db.festivalEdition.findFirstOrThrow({ where: edition });
  // Two acts on one stage at the same time cause the warning of the timetable.
  await db.timetablePerformance.createMany({
    data: ["First Fixture", "Second Fixture", "Cancelled Fixture"].map((artistName, index) => ({
      editionId,
      artistName,
      stage: "Main stage",
      date: new Date("2027-06-10"),
      start: index < 2 ? "18:30" : "20:00",
      status: index < 2 ? "ANNOUNCED" : "CANCELLED",
      sourceUrl: "https://festival.example.test/timetable/",
      observedAt: new Date("2027-06-01"),
    })),
  });
});
test.afterAll(async () => {
  await removeTimetable();
  await db.$disconnect();
});

const open = async (page, path, theme) => {
  await page.goto(path);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
};

const style = (locator, name, pseudo) =>
  locator.evaluate(
    (element, [name, pseudo]) => getComputedStyle(element, pseudo)[name],
    [name, pseudo],
  );
const colour = async (...of) => (await style(...of)).match(/\d+/g).slice(0, 3).map(Number);
const fill = (locator, pseudo) => colour(locator, "backgroundColor", pseudo);

/** The better contrast of the fill and of the border with the page: one of them has to show the shape. */
async function shapeContrast(button) {
  const page = await fill(button.page().locator("body"));
  const shape = [await fill(button), await colour(button, "borderTopColor")];
  return Math.max(...shape.map((color) => contrastRatio(color, page)));
}

for (const theme of ["light", "dark"]) {
  test(
    `shared controls stay readable and large enough in ${theme}`,
    { tag: "@smoke" },
    async ({ page, baseURL }) => {
      test.slow();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.context().addCookies([{ name: "lw_theme", value: theme, url: baseURL }]);

      await open(page, "/submit/", theme);
      const action = page.locator(".submissionForm button");
      expect
        .soft(await shapeContrast(action), "shape of the main action")
        .toBeGreaterThanOrEqual(3);
      expect.soft(await textContrast(action), "main action").toBeGreaterThanOrEqual(4.5);
      expect.soft((await action.boundingBox()).height).toBeGreaterThanOrEqual(44);
      await action.hover();
      expect.soft(await textContrast(action), "hovered main action").toBeGreaterThanOrEqual(4.5);
      const field = page.locator(".submissionForm input").first();
      await field.focus();
      for (const [side, contrast] of await focusFrameContrast(page, field))
        expect.soft(contrast, `${side} side of the focus ring`).toBeGreaterThanOrEqual(3);

      await open(page, "/festivals/synthetic-alpine/2027/", theme);
      for (const selector of [".timetableWarning", ".timetableStage em"])
        expect
          .soft(await textContrast(page.locator(selector)), selector)
          .toBeGreaterThanOrEqual(4.5);

      for (const path of [
        "/",
        "/festivals/synthetic-alpine/",
        "/artists/sample-artist/",
        "/planner/",
      ]) {
        await open(page, path, theme);
        if (path === "/") {
          await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
          const accent = await textContrast(page.locator(".hero h1 em"));
          expect.soft(accent, "accent of the headline").toBeGreaterThanOrEqual(3);

          const track = page.locator(".filterBar .toggle span").first();
          const positions = [];
          for (const state of ["off", "on"]) {
            if (state === "on") await track.click();
            const knob = contrastRatio(await fill(track, "::after"), await fill(track));
            expect.soft(knob, `knob of a switch that is ${state}`).toBeGreaterThanOrEqual(3);
            positions.push(await style(track, "transform", "::after"));
          }
          expect.soft(positions[0], "the knob moves").not.toBe(positions[1]);

          // The card under the pointer is neon, so a neon button would not answer.
          const card = page.locator(".festivalCard").first();
          const compare = card.locator(".compareButton");
          await compare.hover();
          const answer = contrastRatio(await fill(compare), await fill(card));
          expect.soft(answer, "hovered button on a card").toBeGreaterThanOrEqual(3);
        }
        // Rendered only after hydration.
        if (path === "/planner/") await expect(page.locator(".planList")).toBeAttached();
        const small = await page
          .locator("button, select, input, summary, .outlineButton, .siteHeader a")
          .evaluateAll((controls) =>
            controls
              .filter((control) => control.checkVisibility() && control.type !== "hidden")
              // The label of a checkbox belongs to its target.
              .map(
                (control) => (control.type === "checkbox" && control.closest("label")) || control,
              )
              .map((target) => [target.outerHTML.slice(0, 80), target.getBoundingClientRect()])
              .filter(([, { width, height }]) => width < 24 || height < 24)
              .map(([html, { width, height }]) => `${width} x ${height}: ${html}`),
          );
        expect.soft(small, path).toEqual([]);
      }
    },
  );
}

const header = {
  en: ["Festivals", "My plan", "Notifications", "Browse", "About"],
  de: ["Festivals", "Mein Plan", "Benachrichtigungen", "Entdecken", "Über uns"],
  ru: ["Фестивали", "Мой план", "Уведомления", "Каталог", "О проекте"],
};

for (const [language, names] of Object.entries(header)) {
  test(
    `header links fit in one row on phones (${language})`,
    { tag: "@smoke" },
    async ({ page }) => {
      await chooseLanguage(page, language);
      await page.goto("/planner/");
      const links = page.locator(".siteHeader nav").getByRole("link");
      await expect(links).toHaveText(names);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      for (const width of [320, 360, 390, 640, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        const boxes = await links.evaluateAll((elements) =>
          elements.map((element) => {
            const { top, left, right, height } = element.getBoundingClientRect();
            return { top, left, right, height, cut: element.scrollWidth > element.clientWidth };
          }),
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect(boxes).toHaveLength(5);
        if (width >= 360) expect(new Set(boxes.map(({ top }) => top)).size, `${width}px`).toBe(1);
        for (const { left, right, height, cut } of boxes) {
          expect(left).toBeGreaterThanOrEqual(0);
          expect(right).toBeLessThanOrEqual(width);
          expect(height).toBeGreaterThanOrEqual(24);
          expect(cut).toBe(false);
        }
      }
    },
  );
}

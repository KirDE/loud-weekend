import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const locales = {
  en: { recentSetlists: "Recent setlists", profile: "Profile" },
  de: { recentSetlists: "Aktuelle Setlists", profile: "Profil" },
  ru: { recentSetlists: "Недавние сетлисты", profile: "Профиль" },
};

for (const [language, labels] of Object.entries(locales)) {
  test(`${language} artist routes survive navigation and direct reload`, async ({ page }) => {
    await chooseLanguage(page, language);
    await page.goto("/festivals/synthetic-fest/");
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect(page.locator("a.brand")).toHaveAttribute("href", "/");
    if (language !== "en") {
      await expect(page.locator(".festivalLayout h2")).toHaveText(
        language === "de"
          ? ["Line-up 2027", "Veranstaltungsort und Anreise", "Kalender", "Offline-Reisedetails"]
          : ["Лайнап 2027", "Место проведения и проезд", "Календарь", "Данные поездки офлайн"],
      );
      await expect(page.locator(".pageActions option").first()).toHaveText(
        language === "de" ? "Teilnahme wählen" : "Укажите участие",
      );
      await expect(page.locator(".pageActions option")).toHaveText(
        language === "de"
          ? ["Teilnahme wählen", "Dabei", "Vielleicht", "Nicht dabei"]
          : ["Укажите участие", "Пойду", "Возможно", "Не пойду"],
      );
      await page.locator(".pageActions .favoriteButton").click();
      await expect(page.locator(".pageActions .favoriteButton")).toHaveText(
        language === "de" ? "★ Gespeichert" : "★ Сохранено",
      );
      await expect(page.locator(".festivalLinks a[href*=planner]")).toHaveText(
        language === "de" ? "Meinen Plan öffnen →" : "Открыть мой план →",
      );
    }
    await page.locator(`a[href="/artists/sample-artist/"]`).first().click();
    await expect(page).toHaveURL(/\/artists\/sample-artist\/$/);
    await expect(page.getByText(labels.recentSetlists, { exact: true })).toBeVisible();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect(page.getByText(labels.profile, { exact: true })).toBeVisible();

    const appearance = page.locator('.appearances a[href="/festivals/synthetic-fest/2027/"]');
    await expect(appearance).toContainText("2027");
    await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /2027/);
    await page.evaluate(() => {
      window.__artistSourceDocument = true;
    });
    await appearance.focus();
    await page.keyboard.press("Enter");
    const expectedEdition = new URL("/festivals/synthetic-fest/2027/", page.url()).href;
    await expect(page).toHaveURL(expectedEdition);
    expect(await page.evaluate(() => window.__artistSourceDocument)).toBeUndefined();
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect
      .poll(() =>
        page.locator('link[rel="canonical"]').evaluateAll((nodes) => nodes.map((n) => n.href)),
      )
      .toEqual(["https://loudweekend.eu/festivals/synthetic-fest/2027/"]);

    await page.goto("/artists/second-artist/");
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect(page.getByText(labels.profile, { exact: true })).toBeVisible();
  });
}

test("language switching preserves the current artist", async ({ page }) => {
  await page.goto("/artists/sample-artist/");

  for (const language of ["de", "ru", "en"]) {
    const picker = page.locator(".languagePicker select");
    await expect
      .poll(() =>
        picker.evaluate((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps")),
        ),
      )
      .toBe(true);
    await picker.selectOption(language);
    await expect(page).toHaveURL(/\/artists\/sample-artist\/$/);
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    await expect(page.getByText(locales[language].recentSetlists, { exact: true })).toBeVisible();
  }
});

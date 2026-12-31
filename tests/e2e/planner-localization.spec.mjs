import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const locales = {
  en: {
    title: "My festival plan",
    notifications: "Notifications",
    calendar: "Festival calendar",
    map: "Festival map",
    clear: "Clear local data",
    account: "Account sync",
    playlist: "My festival playlist",
    previous: "Previous month",
  },
  de: {
    title: "Mein Festivalplan",
    notifications: "Benachrichtigungen",
    calendar: "Festivalkalender",
    map: "Festivalkarte",
    clear: "Lokale Daten löschen",
    account: "Konto-Synchronisierung",
    playlist: "Meine Festival-Playlist",
    previous: "Vorheriger Monat",
  },
  ru: {
    title: "Мой фестивальный план",
    notifications: "Уведомления",
    calendar: "Календарь фестивалей",
    map: "Карта фестивалей",
    clear: "Удалить локальные данные",
    account: "Синхронизация аккаунта",
    playlist: "Мой фестивальный плейлист",
    previous: "Предыдущий месяц",
  },
};

for (const [locale, copy] of Object.entries(locales)) {
  test(`${locale} planner renders localized navigation, headings and controls`, async ({
    page,
  }) => {
    await chooseLanguage(page, locale);
    await page.goto("/planner/");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page).toHaveURL(/\/planner\/$/);
    await expect(page.getByRole("heading", { level: 1, name: copy.title })).toBeVisible();
    await expect(
      page.locator(".siteHeader").getByText(copy.notifications, { exact: true }),
    ).toBeVisible();
    await expect(
      page.locator(".siteHeader").getByRole("link", {
        name: locale === "en" ? "My plan" : locale === "de" ? "Mein Plan" : "Мой план",
      }),
    ).toHaveAttribute("href", "/planner/");
    await expect(page.getByRole("heading", { level: 2, name: copy.calendar })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: copy.map })).toBeVisible();
    await expect(page.getByRole("button", { name: copy.previous })).toBeVisible();
    await expect(page.getByRole("button", { name: copy.clear })).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: copy.account })).toBeVisible();
    await page.locator('.plannerHeading a[href="/planner/playlist/"]').click();
    await expect(page.getByRole("heading", { level: 1, name: copy.playlist })).toBeVisible();
  });
}

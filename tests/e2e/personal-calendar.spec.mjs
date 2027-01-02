import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";

const labels = {
  en: {
    overlap: "Overlaps with Synthetic Alpine: Jun 10 – 12",
    export: "Download calendar (.ics)",
  },
  de: {
    overlap: "Überschneidet sich mit Synthetic Alpine: 10.–12. Juni",
    export: "Kalender herunterladen (.ics)",
  },
  ru: {
    overlap: "Пересекается с Synthetic Alpine: 10–12 июн.",
    export: "Скачать календарь (.ics)",
  },
};
// ICU puts narrow spaces into dates.
const plain = (text) => text.replace(/\s+/g, " ");

for (const [lang, t] of Object.entries(labels)) {
  test(`selected festivals show conflicts and a separate, current ICS export (${lang})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 850 });
    await page.addInitScript(() => {
      const key = "festival-radar-planner-v1";
      if (!localStorage.getItem(key))
        localStorage.setItem(
          key,
          JSON.stringify({
            favoriteFestivals: ["synthetic-west"],
            attendance: {
              "synthetic-fest": "going",
              "synthetic-alpine": "maybe",
              "synthetic-south": "not-going",
            },
          }),
        );
    });
    await chooseLanguage(page, lang);
    await page.goto("/planner/");
    const overlaps = page.locator(".planList .risk");
    // Each pair stands once, in the row of its later festival.
    await expect(overlaps).toHaveCount(1);
    const overlap = page
      .locator(".planList article")
      .filter({ has: page.getByRole("link", { name: "Synthetic Fest", exact: true }) })
      .locator(".risk");
    expect(plain(await overlap.innerText())).toBe(t.overlap);
    for (const [name, slug] of [
      ["Synthetic Fest", "synthetic-fest"],
      ["Synthetic Alpine", "synthetic-alpine"],
    ])
      await expect(page.getByRole("link", { name, exact: true })).toHaveAttribute(
        "href",
        `/festivals/${slug}/2027/`,
      );
    const exportLink = page.getByRole("link", { name: t.export });
    const data = () =>
      exportLink.getAttribute("href").then((href) => decodeURIComponent(href.split(",")[1]));
    const ics = await data();
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(ics).toContain("DTEND;VALUE=DATE:20270613");
    expect(ics).not.toContain("UID:synthetic-west-");
    const attendance = page
      .locator(".planList article")
      .filter({ has: page.getByRole("link", { name: "Synthetic Alpine", exact: true }) })
      .getByRole("combobox");
    await attendance.selectOption("not-going");
    await expect(overlaps).toHaveCount(0);
    await expect.poll(data).not.toContain("UID:synthetic-alpine-");
    await page.reload();
    await expect(attendance).toHaveValue("not-going");
    await expect(overlaps).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(375);
  });
}

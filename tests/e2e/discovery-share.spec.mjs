import { expect, test } from "@playwright/test";
import { chooseLanguage } from "../support/browser-language.mjs";
import { openFilters } from "../support/open-filters.mjs";

const labels = {
  en: {
    share: "Share filters",
    text: "Include search text",
    artists: "Include artists used for sorting",
    copy: "Copy filter link",
    copied: "Filter link copied.",
  },
  de: {
    share: "Filter teilen",
    text: "Suchtext einschließen",
    artists: "Künstler für die Sortierung einschließen",
    copy: "Filterlink kopieren",
    copied: "Filterlink kopiert.",
  },
  ru: {
    share: "Поделиться фильтрами",
    text: "Добавить текст поиска",
    artists: "Добавить исполнителей для сортировки",
    copy: "Скопировать ссылку на фильтры",
    copied: "Ссылка на фильтры скопирована.",
  },
};
const storageKey = "festival-radar-planner-v1";

for (const [locale, t] of Object.entries(labels)) {
  test(`copy only selected search details and restore a localized link (${locale})`, async ({
    page,
    context,
    browser,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 375, height: 850 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.addInitScript((key) => {
      if (!localStorage.getItem(key))
        localStorage.setItem(key, JSON.stringify({ favoriteArtists: ["artist:second-artist"] }));
    }, storageKey);
    await chooseLanguage(page, locale);
    await page.goto("/");
    const search = page.locator(".search input");
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    await search.fill("Synthetic Fest");
    await page.locator(".discoveryOrder select").selectOption("favorites");
    await expect(page).toHaveURL("/");
    await openFilters(page);
    const share = page.locator("details").filter({ has: page.getByText(t.share, { exact: true }) });
    await share.getByText(t.share, { exact: true }).press("Enter");
    await share.getByRole("button", { name: t.copy }).click();
    await expect(share.getByRole("status")).toHaveText(t.copied);
    const redacted = await page.evaluate(() => navigator.clipboard.readText());
    expect(new URL(redacted).search).toBe("?filters=1&sort=favorites");
    await share.getByLabel(t.text).check();
    await share.getByLabel(t.artists).check();
    await share.getByRole("button", { name: t.copy }).click();
    await expect(share.getByRole("status")).toHaveText(t.copied);
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(new URL(link).searchParams.get("q")).toBe("Synthetic Fest");
    expect(new URL(link).searchParams.getAll("artist")).toEqual(["second-artist"]);

    const other = await browser.newContext({ baseURL, viewport: { width: 375, height: 850 } });
    try {
      const recipient = await other.newPage();
      await recipient.addInitScript((key) => {
        if (!localStorage.getItem(key))
          localStorage.setItem(
            key,
            JSON.stringify({ savedFilters: { query: "Synthetic Alpine" } }),
          );
      }, storageKey);
      const attributedLink = new URL(link);
      attributedLink.searchParams.set("ref", "festival-guide");
      attributedLink.searchParams.append("matchArtist", "second-artist");
      attributedLink.searchParams.append("matchArtist", "sample-artist");
      attributedLink.searchParams.set("artistMatch", "any");
      await recipient.goto(attributedLink.href);
      const recipientSearch = recipient.locator(".search input");
      await expect(recipientSearch).toHaveValue("Synthetic Fest");
      await expect(recipient.locator(".festivalCard h2")).toHaveText(["Synthetic Fest"]);
      await expect(recipient.locator("link[rel=canonical]")).toHaveAttribute("href", /\/$/);
      await recipientSearch.fill("Synthetic West");
      await expect(recipient).toHaveURL(attributedLink.href);
      await expect
        .poll(() =>
          recipient.evaluate(
            (key) => JSON.parse(localStorage.getItem(key))?.savedFilters?.query,
            storageKey,
          ),
        )
        .toBe("Synthetic Alpine");

      // A second linked snapshot must not leave the first one's abandoned
      // local edits waiting to reappear on Back.
      await recipient.evaluate(() => {
        const secondLink = new URL(location.href);
        secondLink.searchParams.set("q", "Synthetic South");
        history.pushState(null, "", secondLink);
      });
      await expect(recipientSearch).toHaveValue("Synthetic South");
      await recipient.goBack();
      await expect(recipientSearch).toHaveValue("Synthetic Fest");
      await recipient.goForward();
      await expect(recipientSearch).toHaveValue("Synthetic South");
      await recipient.goBack();
      await expect(recipientSearch).toHaveValue("Synthetic Fest");

      await recipient.locator(".clearFilters").click();
      await expect(recipient).toHaveURL("/?ref=festival-guide");
      await expect(recipientSearch).toHaveValue("Synthetic Alpine");
      await recipient.goBack();
      await expect(recipientSearch).toHaveValue("Synthetic Fest");
      await recipient.goForward();
      await expect(recipientSearch).toHaveValue("Synthetic Alpine");
      await expect
        .poll(() => recipient.evaluate(() => document.documentElement.scrollWidth))
        .toBeLessThanOrEqual(375);
    } finally {
      await other.close();
    }
  });
}

for (const locale of Object.keys(labels)) {
  test(`restores normalized artist search with country and roster filters (${locale})`, async ({
    page,
  }) => {
    const filters = "filters=1&q=fixture-stage+name&matchArtist=second-artist";
    const search = page.locator(".search input");
    const cards = page.locator(".festivalCard h2");
    await chooseLanguage(page, locale);
    await page.goto(`/?${filters}`);
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    await expect(search).toHaveValue("fixture-stage name");
    await expect(cards).toHaveText(["Synthetic Fest"]);
    await page.goto(`/?${filters}&country=FR`);
    await expect(page.locator(".search")).toHaveAttribute("data-ready", "true");
    await expect(search).toHaveValue("fixture-stage name");
    await expect(cards).toHaveCount(0);
  });
}

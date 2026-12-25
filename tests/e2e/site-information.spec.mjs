import { expect, test } from "@playwright/test";

const copy = {
  en: {
    about: "About",
    heading: "About Loud Weekend",
    faq: "Frequently asked questions",
    calendar: "Can I add festivals to my calendar?",
    planner: "Open the planner",
    source: "Source code",
  },
  de: {
    about: "Über uns",
    heading: "Über Loud Weekend",
    faq: "Häufige Fragen",
    calendar: "Kann ich Festivals in meinen Kalender übernehmen?",
    planner: "Planer öffnen",
    source: "Quellcode",
  },
  ru: {
    about: "О проекте",
    heading: "О Loud Weekend",
    faq: "Частые вопросы",
    calendar: "Можно ли добавить фестивали в календарь?",
    planner: "Открыть планировщик",
    source: "Исходный код",
  },
};

// The development server compiles a route at its first request, which takes longer on a busy machine.
const firstVisit = { timeout: 30_000 };

for (const [lang, t] of Object.entries(copy)) {
  test(`localized About and keyboard-operable FAQ (${lang})`, async ({ page }) => {
    test.slow();
    await page.setViewportSize({ width: 320, height: 850 });
    await page.goto(`/${lang}/submit/`);
    await page.getByRole("navigation").getByRole("link", { name: t.about, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/about/$`), firstVisit);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.heading);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      "href",
      `https://loudweekend.eu/${lang}/about/`,
    );
    await expect(
      page.getByRole("contentinfo").getByRole("link", { name: t.source }),
    ).toHaveAttribute("href", "https://github.com/KirDE/loud-weekend");
    await page.locator(".siteInformation").getByRole("link", { name: t.faq }).click();
    await expect(page).toHaveURL(new RegExp(`/${lang}/faq/$`), firstVisit);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.faq);
    for (const alt of ["en", "de", "ru"]) {
      await expect(page.locator(`link[rel="alternate"][hreflang="${alt}"]`)).toHaveAttribute(
        "href",
        `https://loudweekend.eu/${alt}/faq/`,
      );
    }
    const summary = page.locator(".siteInformation summary").filter({ hasText: t.calendar });
    const link = page.getByRole("link", { name: t.planner });
    await expect(link).toHaveCount(0);
    await summary.focus();
    await summary.press("Enter");
    await expect(link).toHaveAttribute("href", `/${lang}/planner/`);
    await expect(page.locator(".siteInformation")).toHaveAttribute("lang", lang);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(320);
  });
}

/** Clicks until the page answers. At that moment React has not yet hydrated the head of the document. */
function clickEarly(selector) {
  if (location.pathname !== "/de/submit/") return;
  const click = () => {
    const link = document.querySelector(selector);
    let unanswered = !link;
    const listen = (event) => {
      unanswered = !event.defaultPrevented;
      event.preventDefault();
    };
    addEventListener("click", listen);
    link?.click();
    removeEventListener("click", listen);
    if (unanswered) setTimeout(click);
  };
  click();
}

for (const area of ["header", "footer"]) {
  const site = "https://loudweekend.eu";
  const title = `an early click in the ${area} leaves nothing of the old page in the head`;
  test(title, { tag: "@smoke" }, async ({ page }) => {
    test.slow();
    const expectHead = async (path, heading) => {
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading, firstVisit);
      const tags = page.locator('title, link[rel="canonical"], link[hreflang]');
      const links = ["de", "en", "en", "de", "ru"].map((lang) => `${site}/${lang}/${path}/`);
      await expect
        .poll(() => tags.evaluateAll((nodes) => nodes.map((n) => n.href ?? n.textContent).sort()))
        .toEqual([`${heading} · Loud Weekend`, ...links].sort());
    };
    await page.addInitScript(clickEarly, `${area} a[href="/de/about/"]`);
    await page.goto("/de/submit/", { waitUntil: "commit" });
    await expectHead("about", copy.de.heading);

    // A later click stays in the same document.
    await page.waitForFunction(() => Object.keys(document.querySelector("title")).length > 0);
    await page.evaluate(() => {
      window.__sameDocument = true;
    });
    await page.locator(".siteInformation").getByRole("link", { name: copy.de.faq }).click();
    await expectHead("faq", copy.de.faq);
    expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
  });
}

test("unsupported information locale is not indexed as a translated page", async ({ request }) => {
  expect((await request.get("/fr/faq/")).status()).toBe(404);
});

test("information copy follows language changes and reload without changing SEO alternates", async ({
  page,
}) => {
  await page.goto("/en/faq/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.en.faq);
  await page
    .getByRole("contentinfo")
    .getByRole("combobox", { name: "Language" })
    .selectOption("de");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.de.faq);
  await expect(page.locator(".siteInformation")).toHaveAttribute("lang", "de");
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href",
    "https://loudweekend.eu/en/faq/",
  );
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.de.faq);
  await page.goto("/en/about/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(copy.de.heading);
});

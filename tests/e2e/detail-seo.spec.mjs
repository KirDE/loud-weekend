import { expect, test } from "@playwright/test";

const site = "https://loudweekend.eu";
const expected = {
  en: "Announced festival appearances",
  de: "Angekündigte Festivalauftritte",
  ru: "Объявленные выступления",
};

const festivalActs = {
  en: "Announced acts",
  de: "Angekündigte Acts",
  ru: "Объявленные артисты",
};

for (const [language, phrase] of Object.entries(expected)) {
  test(`canonical artist and festival markup comes from the current catalogue (${language})`, async ({
    page,
    request,
  }) => {
    await page.goto(`/${language}/artists/sample-artist/`);
    const description = await page.locator('meta[name="description"]').getAttribute("content");
    expect(description).toContain(phrase);
    expect(description).toContain("Sample Artist");
    expect(description).toContain("Synthetic");
    const canonical = page.locator('link[rel="canonical"]');
    await expect(canonical).toHaveAttribute("href", `${site}/${language}/artists/sample-artist/`);
    for (const alternate of Object.keys(expected)) {
      await expect(page.locator(`link[rel="alternate"][hreflang="${alternate}"]`)).toHaveAttribute(
        "href",
        `${site}/${alternate}/artists/sample-artist/`,
      );
    }
    await page.goto(`/${language}/artists/second-artist/`);
    const second = await page.locator('meta[name="description"]').getAttribute("content");
    expect(second).toContain("Second Artist");
    expect(second).toContain("Synthetic Fest");
    expect(second).not.toBe(description);

    await page.goto(`/${language}/festivals/synthetic-fest/`);
    const event = JSON.parse(
      await page.locator('script[type="application/ld+json"]').textContent(),
    );
    expect(event.url).toBe(`${site}/${language}/festivals/synthetic-fest/`);
    expect(event["@type"]).toBe("MusicEvent");
    const locality = event.location.address.addressLocality;
    expect(locality).toMatch(/^Sample(?: E2E)? City$/);
    await expect(page.locator(".detailHero .eyebrow")).toHaveText(`DE · ${locality}`);
    expect(event.performer).toContainEqual({ "@type": "MusicGroup", name: "Sample Artist" });
    expect(event.offers).toBeUndefined();
    const festivalDescription = page.locator('meta[name="description"]');
    expect(event.description).toBe(await festivalDescription.getAttribute("content"));
    const imagePath = `/api/social/${language}/festivals/synthetic-fest/2027/`;
    expect(event.image).toEqual([`${site}${imagePath}`]);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
      "content",
      event.image[0],
    );
    const image = await request.get(imagePath);
    expect(image.status()).toBe(200);
    expect(image.headers()["content-type"]).toBe("image/png");
    await expect(festivalDescription).toHaveAttribute("content", /Synthetic Fest 2027/);
    await expect(festivalDescription).toHaveAttribute("content", new RegExp(locality));
    await expect(festivalDescription).toHaveAttribute(
      "content",
      new RegExp(`${festivalActs[language]}: Sample Artist`),
    );
    await expect(canonical).toHaveAttribute(
      "href",
      `${site}/${language}/festivals/synthetic-fest/`,
    );
    for (const alternate of Object.keys(expected)) {
      await expect(page.locator(`link[rel="alternate"][hreflang="${alternate}"]`)).toHaveAttribute(
        "href",
        `${site}/${alternate}/festivals/synthetic-fest/`,
      );
    }

    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/${language}/festivals/synthetic-fest/2027/`);
      const editionEvent = JSON.parse(
        await page.locator('script[type="application/ld+json"]').textContent(),
      );
      expect(editionEvent.url).toBe(`${site}/${language}/festivals/synthetic-fest/2027/`);
      expect(editionEvent.performer).toEqual(event.performer);
      expect(editionEvent.description).toBe(await festivalDescription.getAttribute("content"));
      expect(editionEvent.image).toEqual(event.image);
      expect(editionEvent.location).toEqual(event.location);
      expect(editionEvent.offers).toBeUndefined();
      await expect(festivalDescription).toHaveAttribute("content", /Synthetic Fest 2027/);
      await expect(festivalDescription).toHaveAttribute(
        "content",
        new RegExp(`${festivalActs[language]}: Sample Artist`),
      );
      await expect(canonical).toHaveCount(1);
      await expect(canonical).toHaveAttribute(
        "href",
        `${site}/${language}/festivals/synthetic-fest/2027/`,
      );
      for (const alternate of Object.keys(expected)) {
        await expect(
          page.locator(`link[rel="alternate"][hreflang="${alternate}"]`),
        ).toHaveAttribute("href", `${site}/${alternate}/festivals/synthetic-fest/2027/`);
      }
    }
  });
}

test("default exact edition has its own description and structured URL", async ({ page }) => {
  await page.goto("/festivals/synthetic-fest/2027/");
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    /Synthetic Fest 2027.*Announced acts: Sample Artist/,
  );
  const event = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent());
  expect(event.url).toBe(`${site}/festivals/synthetic-fest/2027/`);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", event.url);
  await expect(page.locator('meta[name="description"]')).toHaveAttribute(
    "content",
    event.description,
  );
  expect(event.image).toEqual([`${site}/api/social/en/festivals/synthetic-fest/2027/`]);
});

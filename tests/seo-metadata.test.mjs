import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

import { artistMusicGroup, festivalDescription, festivalMusicEvent } from "../lib/seo.ts";
import { festival } from "./support/catalog.ts";
import { socialPreviewMetadata } from "../lib/social-preview.ts";
const sitemapSource = await readFile(new URL("../app/sitemap.ts", import.meta.url), "utf8");

test("all indexable route classes define self-canonical metadata", async () => {
  const routes = [
    "festivals/[slug]",
    "artists/[slug]",
    "countries/[code]",
    "months/[month]",
    "archive",
    "submit",
    "festivals/[slug]/[year]",
  ];
  for (const route of routes) {
    const source = await readFile(new URL(`../app/${route}/page.tsx`, import.meta.url), "utf8");
    assert.match(source, route.startsWith("artists") ? /artistMetadata/ : /canonical/);
  }
  const editions = await readFile(
    new URL("../app/editions/[year]/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(editions, /seasonMetadata\(/);
  const seasonPage = await readFile(new URL("../lib/season-page.tsx", import.meta.url), "utf8");
  assert.match(seasonPage, /canonical:/);
});

test("sitemap uses content timestamps rather than future event dates", () => {
  assert.match(sitemapSource, /readSitemapPublications/);
  assert.doesNotMatch(sitemapSource, /CATALOG_UPDATED_AT|lastModified:\s*(?:startDate|updatedAt)/);
});

test("MusicEvent requires valid dates without inventing unknown dates", () => {
  for (const language of ["en", "de", "ru"]) {
    for (const dates of [
      { startDate: undefined, endDate: undefined },
      { startDate: undefined },
      { startDate: "2027-02-30" },
      { endDate: "2027-01-01" },
    ]) {
      assert.equal(festivalMusicEvent({ ...festival, ...dates }, language), null);
    }
    const event = festivalMusicEvent({ ...festival, endDate: undefined }, language);
    assert.equal(event.startDate, festival.startDate);
    assert.equal(event.endDate, undefined);
  }
});

test("Dated MusicEvent never turns aggregate stock into a priced offer", () => {
  const event = festivalMusicEvent({ ...festival, ticketStatus: "unknown" }, "de");
  assert.equal(event.offers, undefined);
  assert.equal(event.location.address.addressLocality, festival.city);
  assert.deepEqual(event.performer, [{ "@type": "MusicGroup", name: "Sample Artist" }]);
  assert.equal(event.url, "https://loudweekend.eu/festivals/synthetic-fest/");
  const soldOut = festivalMusicEvent({
    ...festival,
    ticketStatus: "sold_out",
    ticketsUrl: "https://example.test/tickets",
  });
  assert.equal(soldOut.startDate, festival.startDate);
  assert.equal(soldOut.offers, undefined);
});

test("festival descriptions localize published dates and announced acts without promising a full roster", () => {
  const item = {
    ...festival,
    lineup: ["Sample Artist", "Second Act", "Third Act", "Fourth Act"],
  };
  for (const [language, country, date, label] of [
    ["en", "Germany", /Jun 10, 2027/, "Announced acts"],
    ["de", "Deutschland", /10. Juni? 2027/, "Angekündigte Acts"],
    ["ru", "Германия", /10 июн.*2027/, "Объявленные артисты"],
  ]) {
    const description = festivalDescription(item, language);
    assert.ok(description.startsWith(`Synthetic Fest 2027 · Sample City, ${country} · `));
    assert.match(description, date);
    assert.ok(description.includes(label));
    assert.match(description, /Sample Artist.*Second Act.*Third Act/);
    assert.equal(description.match(/Sample Artist/g).length, 1);
    assert.doesNotMatch(description, /Fourth Act|tickets|playlist/);
  }
});

test("festival descriptions do not invent missing edition, dates, locality or acts", () => {
  const description = festivalDescription(
    {
      ...festival,
      editionYear: undefined,
      startDate: "2027-02-30",
      endDate: undefined,
      city: "",
      headliners: [],
      lineup: [],
    },
    "de",
  );
  assert.equal(description, "Synthetic Fest · Deutschland.");
  const fallback = festivalDescription(
    {
      ...festival,
      editionYear: undefined,
      startDate: undefined,
      endDate: undefined,
      city: "",
      country: "",
      headliners: [],
      lineup: [],
    },
    "ru",
  );
  assert.equal(fallback, "Synthetic Fest · Информация о фестивале на Loud Weekend.");
});

test("exact-edition schema preserves its year URL and unknown offers", () => {
  const path = `/festivals/${festival.slug}/2027`;
  const event = festivalMusicEvent(festival, "ru", path);
  assert.equal(event.url, "https://loudweekend.eu/festivals/synthetic-fest/2027/");
  assert.deepEqual(event.performer, festivalMusicEvent(festival).performer);
  assert.equal(event.offers, undefined);
});

test("MusicEvent reuses localized descriptions and exact-edition preview images", () => {
  for (const language of ["en", "de", "ru"]) {
    const event = festivalMusicEvent(festival, language);
    assert.equal(event.description, festivalDescription(festival, language));
    assert.deepEqual(event.image, [
      `https://loudweekend.eu/api/social/${language}/festivals/synthetic-fest/2027/`,
    ]);
    assert.equal(event.organizer, undefined);
  }
  assert.equal(festivalMusicEvent({ ...festival, editionYear: undefined }).image, undefined);
  assert.equal(festivalMusicEvent({ ...festival, recordState: "tracking" }).image, undefined);
  assert.deepEqual(festivalMusicEvent({ ...festival, recordState: "archived" }).image, [
    "https://loudweekend.eu/api/social/en/festivals/synthetic-fest/2027/",
  ]);
});

test("an artist is described with known facts and dated, confirmed appearances only", () => {
  const artist = { slug: "sample", name: "Sample", aliases: [], genres: [], links: [] };
  const url = "https://loudweekend.eu/artists/sample/";
  const base = { "@context": "https://schema.org", "@type": "MusicGroup", name: "Sample", url };
  const undated = { ...festival, startDate: undefined };
  const cancelled = { ...festival, cancelled: true };
  assert.deepEqual(artistMusicGroup(artist, [undated, cancelled]), base);

  const group = artistMusicGroup(
    {
      ...artist,
      aliases: ["The Sample"],
      genres: ["Doom"],
      links: [
        { label: "Website", url: "https://sample.example/", source: "wikidata", verified: true },
        { label: "Website", url: "https://other.example/", source: "wikidata", verified: false },
      ],
      media: { picture: { url: "/api/artist-pictures/sample.webp" }, texts: {} },
    },
    [festival, undated],
  );
  const { event, ...facts } = group;
  assert.deepEqual(facts, {
    ...base,
    alternateName: ["The Sample"],
    genre: ["Doom"],
    image: "https://loudweekend.eu/api/artist-pictures/sample.webp",
    sameAs: ["https://sample.example/"],
  });
  const { name, startDate, endDate, location } = festivalMusicEvent(festival);
  assert.deepEqual(event, [
    {
      "@type": "MusicEvent",
      name,
      startDate,
      endDate,
      location,
      url: "https://loudweekend.eu/festivals/synthetic-fest/2027/",
    },
  ]);
});

test("event and social URLs share the configured deployment base path", () => {
  const prior = process.env.NEXT_PUBLIC_BASE_PATH;
  try {
    process.env.NEXT_PUBLIC_BASE_PATH = "/preview";
    for (const language of ["en", "de", "ru"]) {
      const path = `/festivals/${festival.slug}/2027/`;
      const event = festivalMusicEvent(festival, language, path);
      const social = socialPreviewMetadata(
        { kind: "festivals", slug: festival.slug, name: festival.name, year: 2027 },
        path,
        language,
      );
      assert.equal(event.url, `https://loudweekend.eu/preview${path}`);
      assert.equal(event.url, social.openGraph.url);
      assert.deepEqual(event.image, [social.openGraph.images[0].url]);
      assert.match(social.openGraph.images[0].url, /\/preview\/api\/social\//);
    }
    const picture = { url: "/api/artist-pictures/sample.webp" };
    const artist = { slug: "sample", name: "Sample", aliases: [], genres: [], links: [] };
    const { image } = artistMusicGroup({ ...artist, media: { picture, texts: {} } }, []);
    assert.equal(image, "https://loudweekend.eu/preview/api/artist-pictures/sample.webp");
  } finally {
    if (prior === undefined) delete process.env.NEXT_PUBLIC_BASE_PATH;
    else process.env.NEXT_PUBLIC_BASE_PATH = prior;
  }
});

test("archived and tracking ticket claims are absent from schema, including free entry", () => {
  for (const ticketStatus of ["available", "low", "sold_out", "free"]) {
    const item = { ...festival, ticketStatus, ticketsUrl: "https://example.test/tickets" };
    for (const recordState of ["archived", "tracking"]) {
      const event = festivalMusicEvent({ ...item, recordState });
      assert.equal(
        event.offers,
        undefined,
        `${recordState}/${ticketStatus} must not advertise stock`,
      );
      assert.equal(event.isAccessibleForFree, undefined);
    }
    const current = festivalMusicEvent({ ...item, recordState: "current" });
    if (ticketStatus === "free") assert.equal(current.isAccessibleForFree, true);
    else assert.equal(current.offers, undefined);
  }
});

test("MusicEvent uses a reviewed organizer for this edition, not the festival title or ticket seller", () => {
  const organizer = {
    editionYear: festival.editionYear,
    name: "Sample Festival Productions",
    url: "https://promoter.example.test/",
  };
  const item = { ...festival, organizer, ticketsUrl: "https://seller.example.test/" };
  for (const language of ["en", "de", "ru"]) {
    assert.deepEqual(festivalMusicEvent(item, language).organizer, {
      "@type": "Organization",
      name: organizer.name,
      url: organizer.url,
    });
    assert.equal(festivalMusicEvent(festival, language).organizer, undefined);
    assert.equal(festivalMusicEvent({ ...item, editionYear: 2028 }, language).organizer, undefined);
    assert.equal(
      festivalMusicEvent({ ...item, recordState: "tracking" }, language).organizer,
      undefined,
    );
  }
  assert.deepEqual(
    festivalMusicEvent({
      ...item,
      organizer: { ...organizer, url: undefined },
    }).organizer,
    { "@type": "Organization", name: organizer.name },
  );
});

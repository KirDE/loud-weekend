import assert from "node:assert/strict";
import test from "node:test";
import { publicSeasonEditions } from "../lib/catalog/seasons.ts";
import { festivalDescription } from "../lib/seo.ts";
import { festival } from "./support/catalog.ts";
import { loadRoute } from "./support/load-route.mjs";

const languages = ["en", "de", "ru"];

async function readMetadata(editions, params, language = "en") {
  const route = await loadRoute("festivals/[slug]/[year]/page.tsx", {
    "@/lib/db": { db: {} },
    "@/lib/request-language": { requestLanguage: async () => language },
    "@/lib/catalog/repository": { getCatalog: async () => ({ editions }) },
    "@/lib/catalog/playlist-refresh-readback": {},
  });
  assert.equal(route.dynamic, "force-dynamic");
  return route.generateMetadata({ params: Promise.resolve(params) });
}

test("an edition has one address, and only a tracked one names no preview image", async () => {
  for (const recordState of ["current", "archived", "tracking"]) {
    const item = {
      ...festival,
      slug: "fixture",
      name: "Fixture Festival",
      editionYear: 2026,
      recordState,
      snapshotAt: recordState === "archived" ? "2026-11-01T00:00:00Z" : undefined,
      provenance: [{ field: "edition" }],
    };
    for (const language of languages) {
      const meta = await readMetadata([item], { slug: item.slug, year: "2026" }, language);
      assert.equal(meta.title, "Fixture Festival 2026");
      assert.equal(meta.description, festivalDescription(item, language));
      assert.deepEqual(meta.alternates, { canonical: "/festivals/fixture/2026/" });
      assert.equal(meta.openGraph.url, "https://loudweekend.eu/festivals/fixture/2026/");
      const image = `https://loudweekend.eu/api/social/${language}/festivals/fixture/2026/`;
      for (const preview of [meta.openGraph, meta.twitter])
        assert.equal(preview?.images?.[0].url, recordState === "tracking" ? undefined : image);
    }
  }
});

test("invalid, unknown and unreviewed tracking editions have no metadata", async () => {
  const editions = [
    { slug: "fixture", editionYear: 2028, recordState: "tracking", provenance: [] },
  ];
  for (const year of ["02028", "2e3", "0000", "2027", "2028"])
    assert.deepEqual(await readMetadata(editions, { slug: "fixture", year }), {});
  assert.deepEqual(await readMetadata(editions, { slug: "unknown", year: "2028" }), {});
});

test("an archive record without a snapshot has no metadata despite edition provenance", async () => {
  const item = {
    slug: "fixture",
    name: "Fixture Festival",
    editionYear: 2026,
    recordState: "archived",
    provenance: [{ field: "edition" }],
  };
  assert.deepEqual(publicSeasonEditions([item]), []);
  for (const language of languages)
    assert.deepEqual(await readMetadata([item], { slug: item.slug, year: "2026" }, language), {});
});

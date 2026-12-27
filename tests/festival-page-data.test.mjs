import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { transform } from "esbuild";
import { festival } from "./support/catalog.ts";

const require = createRequire(import.meta.url);
const item = {
  ...festival,
  headliners: ["Sample Artist"],
  lineup: ["Second Artist", "Past Act", "Act Without Profile"],
  recordState: "current",
  completeness: "partial",
  provenance: [],
};
const elsewhere = {
  ...item,
  slug: "elsewhere",
  countryCode: "FI",
  startDate: "2027-08-10",
  endDate: "2027-08-12",
  headliners: ["Act Elsewhere"],
  lineup: [],
};
const catalogue = {
  festivals: [item, elsewhere],
  editions: [item],
  artists: [
    { name: "Sample Artist", slug: "sample-artist", spotifyStats: { popularity: 40 } },
    { name: "Second Artist", slug: "second-artist" },
    { name: "Act Elsewhere", slug: "act-elsewhere", spotifyStats: { popularity: 90 } },
  ],
  pastArtists: [
    { name: "Past Act", slug: "past-act" },
    { name: "Past Act Elsewhere", slug: "past-act-elsewhere" },
  ],
  playlists: {},
  editionPlaylists: {},
  discoveryLineups: {
    artistSlugsByFestival: {
      [item.slug]: ["sample-artist", "second-artist"],
      elsewhere: ["act-elsewhere"],
    },
    artistNamesBySlug: {
      "sample-artist": "Sample Artist",
      "second-artist": "Second Artist",
      "act-elsewhere": "Act Elsewhere",
    },
    legacyFavoriteSlugs: { "Old Sample Name": "sample-artist", "Act Elsewhere": "act-elsewhere" },
  },
};
const routes = {
  festival: ["festivals/[slug]", { slug: item.slug }],
  localizedFestival: ["[lang]/festivals/[slug]", { lang: "de", slug: item.slug }],
  edition: ["festivals/[slug]/[year]", { slug: item.slug, year: "2027" }],
  country: ["countries/[code]", { code: "de" }],
  month: ["months/[month]", { month: "06" }],
};

// Run the real route with its database readers replaced and its content component left unrendered.
async function openRoute([route, params]) {
  const reads = [];
  const props = {};
  const content = () => null;
  const stubs = {
    "@/lib/db": { db: {} },
    "@/lib/catalog/repository": {
      getCatalog: async (options = {}) => {
        reads.push(options);
        return catalogue;
      },
    },
    "@/lib/catalog/arrival-facts": { readArrivalFacts: async () => [] },
    "@/lib/catalog/camping-facts": { readCampingFacts: async () => [] },
    "@/lib/catalog/field-changes": { readFieldChanges: async () => [] },
    "@/lib/catalog/festival-overviews": { readFestivalOverview: async () => undefined },
    "@/lib/catalog/playlist-refresh-readback": { getPlaylistRefreshFailures: async () => ({}) },
    "@/lib/catalog/public-history": { readEditionHistory: async () => [] },
    "@/components/EditionHistory": { EditionHistory: () => null },
    "@/components/FestivalDetail": { FestivalDetail: content },
    "@/components/PublicCatalogPages": {
      FestivalEditionContent: content,
      CountryContent: content,
      MonthContent: content,
    },
  };
  const source = await readFile(new URL(`../app/${route}/page.tsx`, import.meta.url), "utf8");
  const { code } = await transform(source, { loader: "tsx", jsx: "automatic", format: "cjs" });
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(
    (id) => stubs[id] ?? require(id.replace("@/", "../")),
    module,
    module.exports,
  );
  const request = { params: Promise.resolve(params) };
  const metadata = await module.exports.generateMetadata(request);
  const visit = (node) => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node?.type === content) Object.assign(props, node.props);
    else if (node?.props) visit(node.props.children);
  };
  visit(await module.exports.default(request));
  return { metadata, props, reads };
}

for (const [name, options] of Object.entries({
  festival: { includeFreshness: true },
  localizedFestival: { includeFreshness: true },
  edition: {},
  country: { includeComparisonTripFacts: true },
})) {
  test(`${name} page: metadata and body share one catalogue read`, async () => {
    const { metadata, reads } = await openRoute(routes[name]);
    assert.ok(metadata.title);
    // getCatalog() shares a snapshot within a request only between equal options.
    assert.deepEqual(reads, [options, options]);
  });
}

for (const name of ["festival", "localizedFestival", "edition"]) {
  test(`${name} page: the browser receives only the artists of the shown line-up`, async () => {
    const { props } = await openRoute(routes[name]);
    assert.deepEqual(props.artistSlugs, {
      "Sample Artist": "sample-artist",
      "Second Artist": "second-artist",
      // An archived edition links the acts that have no current one.
      ...(name === "edition" && { "Past Act": "past-act" }),
    });
    if (name !== "edition") {
      assert.deepEqual(props.artistPopularity, { "Sample Artist": 40, "Second Artist": null });
      assert.deepEqual(
        props.festivals.map(({ slug }) => slug),
        ["elsewhere"],
      );
      assert.doesNotMatch(JSON.stringify(props.festivals), /Act Elsewhere/);
    }
  });
}

for (const name of ["country", "month"]) {
  test(`${name} page: the browser receives only the line-ups of the listed festivals`, async () => {
    const { props } = await openRoute(routes[name]);
    assert.deepEqual(props.festivals, [item]);
    assert.deepEqual(props.discoveryLineups, {
      artistSlugsByFestival: { [item.slug]: ["sample-artist", "second-artist"] },
      artistNamesBySlug: { "sample-artist": "Sample Artist", "second-artist": "Second Artist" },
      legacyFavoriteSlugs: { "Old Sample Name": "sample-artist" },
    });
  });
}

test("the country page description counts its festival records", async (t) => {
  t.after(() => (catalogue.festivals = [item, elsewhere]));
  for (const [festivals, records] of [
    [[item], "1 festival record"],
    [[item, { ...item, slug: "second-fest" }], "2 festival records"],
  ]) {
    catalogue.festivals = festivals;
    const { metadata } = await openRoute(routes.country);
    assert.equal(
      metadata.description,
      `Official sources and edition information for ${records} in Testland.`,
    );
  }
});

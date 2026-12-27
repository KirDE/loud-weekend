import assert from "node:assert/strict";
import { glob, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { Festival } from "../lib/domain/festival.ts";
import { festivalGenres, festivalMatchesDiscoveryFilters } from "../lib/festival-discovery.ts";
import { identityBranches } from "./support/identity-branches.ts";

// A small, non-catalogue fixture: consumers can use the domain contract without
// loading the live festival data or its JSON overlays.
function makeFestival(overrides: Partial<Festival> = {}): Festival {
  return {
    slug: "synthetic-fest",
    name: "Synthetic Fest",
    country: "Germany",
    countryCode: "DE",
    headliners: [],
    lineup: [],
    officialUrl: "https://example.test/",
    status: "tba",
    ticketStatus: "unknown",
    updatedAt: "2026-01-01T00:00:00Z",
    genres: ["metal"],
    ...overrides,
  };
}

test("domain consumers work with a synthetic festival, independent of the seed", () => {
  const item = makeFestival({
    genres: ["Doom Metal"],
    coordinates: { latitude: 52.52, longitude: 13.405 },
  });
  assert.deepEqual(festivalGenres([item]), ["doom metal"]);
  assert.equal(
    festivalMatchesDiscoveryFilters(item, {
      genre: "doom metal",
      origin: item.coordinates,
      maxDistanceKm: 1,
    }),
    true,
  );
  assert.equal(
    festivalMatchesDiscoveryFilters(makeFestival(), { maxDistanceKm: 1, origin: item.coordinates }),
    false,
  );
});

test("domain types and DB catalogue repository do not depend on live data modules", async () => {
  for (const file of ["festival", "edition", "artist"]) {
    const source = await readFile(
      new URL("../lib/domain/" + file + ".ts", import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(source, /from\s*["'][^"']*data\//);
  }
  const repository = await readFile(
    new URL("../lib/catalog/repository.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(repository, /from\s*["'][^"']*data\//);
});

/** An entry of a map or a list that leads from a short name to one page or identifier at a provider. */
const providerEntry = new RegExp(
  String.raw`["']?\b[\w-]+["']?\s*[:,]\s*\{?[^\n{}]*["'\x60](?:` +
    String.raw`(https?://[^/"'\s]+/)[^"'\s?#]*[a-z\d]/?|[\w-]+-[\da-f]{6,}\.html|` +
    String.raw`(?=[A-Za-z]*\d)[A-Za-z\d]{22}|(?:PL|UC|OL)[\w-]{16,})["'\x60]`,
  "g",
);
/** Three entries of one provider make a map. A list of the providers themselves is none. */
function holdsProviderMap(source: string) {
  const entries = Map.groupBy(source.matchAll(providerEntry), ([, site]) => site);
  return entries.values().some(({ length }) => length >= 3);
}

test("no code holds a map from festivals or artists to their pages at a provider", async () => {
  const map = (page: (slug: string) => string) =>
    ["first-fest", "second", "third"].map((slug) => `  "${slug}": ${page(slug)},`).join("\n");
  for (const page of [
    (slug: string) => `"${slug}-13d6bd4d.html"`,
    (slug: string) => `"https://provider.example/festivals/${slug}/"`,
    () => '{ spotify: "0123456789abcdefABCDEF" }',
  ])
    assert.ok(holdsProviderMap(map(page)));
  const pairs = map((slug) => `"https://provider.example/${slug}"`).replaceAll(":", ",");
  assert.ok(holdsProviderMap(pairs.replaceAll("https,", "https:")));

  const found = [];
  for await (const file of glob("{app,components,lib}/**/*.{ts,tsx,mjs}"))
    if (holdsProviderMap(await readFile(file, "utf8"))) found.push(file);
  assert.deepEqual(found, []);
});

test("the production importer selects no behaviour by festival, edition or source", async () => {
  const entries = [
    "scripts/ingest-festivals.mjs",
    "scripts/drain-ingestion-notifications.mjs",
    "scripts/export-ingestion-review-queue.mjs",
    "scripts/import-event-receiver.mjs",
    "scripts/program-repair-command.mjs",
    "scripts/date-review-command.mjs",
    "lib/admin-store.ts",
    "lib/catalog/publication.ts",
    // The sandbox starts this module by its path, so no import leads to it.
    "lib/ingestion/recipe-program/worker.ts",
  ];
  for await (const file of glob([
    "app/api/{admin,ingestion}/**/route.ts",
    "scripts/*-review-{client,command,relay}.mjs",
  ]))
    entries.push(file);
  // Ticket, music and artist-link platforms are shared by many festivals.
  const { files, findings } = await identityBranches(entries, [
    "weezevent.com",
    "4-redirect",
    "spotify.com",
    "youtube.com",
    "youtu.be",
    "musicbrainz.org",
    "instagram.com",
    "facebook.com",
    "tiktok.com",
    "x.com",
    "twitter.com",
    "linktr.ee",
  ]);
  for (const file of [
    "app/api/admin/importer-recipes/route.ts",
    "lib/ingestion/policy.ts",
    "lib/ingestion/recipes/program-candidate-plan.ts",
    "lib/ingestion/recipes/import-event.ts",
  ])
    assert.ok(files.includes(file), `${file} must stay in the checked import closure`);
  assert.deepEqual(
    files.filter((file) => file.includes("adapters/")),
    [],
  );
  assert.deepEqual(findings, []);
});

test("the importer check sees literal identities through constants, aliases and parameters", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "importer-boundary-"));
  const prelude = `
    import { imported, listed } from "./constants.ts";
    declare const row: { slug: string; url: string; status: string; festivalId: string };
    declare const known: Map<string, string>;
    const names = new Set(["sample-fest"]);
    const rules = { "sample-fest": 1 } as Record<string, number>;
    const { slug: alias } = row;
    const host = new URL(row.url).hostname;
    const isSpecial = (value: string) => value === "sample-fest";
    function generic(expected: string) { return row.slug === expected; }
  `;
  const rejected = [
    'row.slug === "sample-fest"',
    '"sample-fest" !== alias',
    "alias === imported",
    "row.festivalId.trim() === `edition-one`",
    '`${row.slug}:2027` === "sample-fest:2027"',
    "names.has(alias)",
    "listed.includes(row.slug)",
    "rules[row.slug]",
    "row.slug in rules",
    "Object.hasOwn(rules, alias)",
    "/^(?:sample|other)-fest$/.test(row.slug)",
    'host === "www.sample-fest.test"',
    'row.url.startsWith("https://www.sample-fest.test/")',
    "/sample-fest\\.test$/.test(host)",
    "isSpecial(alias)",
    '(() => { switch (row.slug) { case "sample-fest": return 1; } })()',
  ];
  const accepted = [
    "row.slug === row.festivalId",
    "known.get(row.slug)",
    "generic(row.slug)",
    'row.status === "confirmed"',
    'row.slug === ""',
    'row.url.startsWith("https://")',
    "/^[a-z0-9][a-z0-9-]{0,179}$/.test(row.slug)",
    'host.endsWith(".platform.test") && host !== "platform.test"',
    'new Set(["fetch", "claim"]).has(row.status)',
  ];
  try {
    await writeFile(
      path.join(directory, "constants.ts"),
      'export const imported = "sample-fest";\nexport const listed = ["sample-fest"] as const;\n',
    );
    const scan = async (expressions: string[]) => {
      const entry = path.join(directory, "entry.ts");
      const lines = expressions.map((value, index) => `export const check${index} = ${value};`);
      await writeFile(entry, prelude.trim().replaceAll("\n", " ") + "\n" + lines.join("\n") + "\n");
      const { findings } = await identityBranches([entry], ["platform.test"]);
      return new Set(findings.map((finding) => Number(/entry\.ts:(\d+)/.exec(finding)?.[1])));
    };
    const missed = await scan(rejected);
    assert.deepEqual(
      rejected.filter((_value, index) => !missed.has(index + 2)),
      ["isSpecial(alias)"],
    );
    assert.ok(missed.has(1), "the comparison behind the parameter is reported in the helper");
    assert.deepEqual([...(await scan(accepted))], []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

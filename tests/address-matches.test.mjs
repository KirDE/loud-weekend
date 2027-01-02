import assert from "node:assert/strict";
import test from "node:test";
import { addressMatches } from "../lib/catalog/address-matches.ts";

const edition = (slug, name, editionYear, recordState = "current") => ({
  slug,
  name,
  editionYear,
  recordState,
  snapshotAt: recordState === "archived" ? "2026-01-01T00:00:00Z" : undefined,
  provenance: [],
});
const catalogue = {
  editions: [
    edition("retired-days", "Retired Days", 2024, "archived"),
    edition("retired-days", "Retired Days", 2025, "archived"),
    edition("sample-rock", "Sample Rock Festival", 2026, "archived"),
    edition("sample-rock", "Sample Rock Festival", 2027),
    edition("sample-rock", "Sample Rock Festival", 2028, "tracking"),
  ],
  artists: [
    { slug: "mot-rtest", name: "Mötörtest", aliases: ["The Testers"] },
    { slug: "sample-from-1979", name: "Sample From 1979", aliases: [] },
    ...["a", "b", "c", "d", "e"].map((key) => ({
      slug: `iron-${key}`,
      name: `Iron ${key.toUpperCase()}`,
      aliases: [],
    })),
  ],
  pastArtists: [{ slug: "past-act", name: "Päst Act", aliases: [] }],
};
const festivals = (slug) => addressMatches("festivals", slug, catalogue);
const artists = (slug) => addressMatches("artists", slug, catalogue);

test("a mistyped or outdated festival address leads to its current edition", () => {
  const match = [{ name: "Sample Rock Festival 2027", href: "/festivals/sample-rock/2027/" }];
  for (const slug of ["sample-rok", "sample-rock", "sample-rock-2025", "sample-rock-festival"])
    assert.deepEqual(festivals(slug), match, slug);
});

test("a festival without a current edition leads to its latest public one", () => {
  assert.deepEqual(festivals("retired-dayz"), [
    { name: "Retired Days 2025", href: "/festivals/retired-days/2025/" },
  ]);
});

test("artist addresses match the slug, the spelled name and the aliases", () => {
  const match = [{ name: "Mötörtest", href: "/artists/mot-rtest/" }];
  for (const slug of ["mot-rtst", "motortest", "mötörtest", "the-testers"])
    assert.deepEqual(artists(slug), match, slug);
});

test("artist addresses also match acts of past editions, because they keep a page", () => {
  const match = [{ name: "Päst Act", href: "/artists/past-act/" }];
  for (const slug of ["past-atc", "pastact", "päst-act"])
    assert.deepEqual(artists(slug), match, slug);
});

test("a year in an artist address is a part of the name", () => {
  const match = [{ name: "Sample From 1979", href: "/artists/sample-from-1979/" }];
  assert.deepEqual(artists("smple-from-1979"), match);
  assert.deepEqual(artists("iron-1975"), []);
});

test("matches are limited, and an address without a similar record has none", () => {
  assert.equal(artists("iron").length, 4);
  for (const slug of ["x", "nothing-like-it", "-", "i".repeat(100)])
    assert.deepEqual([...artists(slug), ...festivals(slug)], [], slug);
});

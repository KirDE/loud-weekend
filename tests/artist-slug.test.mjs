import assert from "node:assert/strict";
import test from "node:test";
import {
  createReviewedLineupArtists,
  reviewedLineupNameConflicts,
} from "../lib/catalog/publication.ts";
import { bridges } from "../lib/transaction-bridge.ts";
import { storedRows } from "./support/stored-rows.mjs";

const artist = (slug, name, aliases = []) => ({ id: slug, slug, name, aliases });

/** Addresses of new artists from the resolver that every publication uses. */
async function createdSlugs(names, stored = []) {
  const db = { artist: { findMany: async () => stored } };
  const created = { rows: [], create: async (data) => ({ id: "new", ...data }) };
  bridges.set(db, Promise.resolve(storedRows({ Artist: { ...created, select: () => created } })));
  const { artists } = await createReviewedLineupArtists(db, names, "2027-01-01T00:00:00.000Z");
  return artists.map(({ slug }) => slug);
}

test("accented, Cyrillic and Japanese names of one bill get an address each", async () => {
  const addresses = {
    "Sample Act 2 & Friends": "sample-act-2-friends",
    MØL: "mol",
    MÅL: "mal",
    "Ægir Þórðarson": "aegir-thordarson",
    "Łódź Çırağan Groß": "lodz-ciragan-gross",
    "Ŧrust Ħal Ŋala": "trust-hal-nala",
    // One Latin letter or digit is enough for an ordinary address.
    "Пример 7": "7",
    Пример: "artist-266f263f",
    見本: "artist-24ab53a2",
  };
  const names = Object.keys(addresses);
  assert.deepEqual(reviewedLineupNameConflicts(names, []), []);
  assert.deepEqual(await createdSlugs(names), Object.values(addresses));
});

test("case and Unicode form do not change an address", async () => {
  for (const name of ["Mötley Ångström", "Чёрный Йод", "見本バンド"]) {
    const [slug] = await createdSlugs([name]);
    for (const variant of [name.normalize("NFD"), name.toUpperCase(), name.toLowerCase()])
      assert.deepEqual(await createdSlugs([variant]), [slug], variant);
  }
});

test("a respelled name stays blocked by the artist who owns its address", async () => {
  // The first three keep an address from before accents were folded.
  const accented = artist("m-tley-act", "Mötley Act");
  const renamed = artist("k-rb-act", "Another Name", ["Kürb Act"]);
  const nordic = artist("m-l", "MØL");
  const compound = artist("sample-feat-guest", "Sample Feat. Guest");
  const cyrillic = artist("artist-266f263f", "Пример");
  const stored = [accented, renamed, nordic, compound, cyrillic];
  for (const [name, owner] of [
    ["MÖTLEY-ACT", accented],
    ["Motley Act", accented],
    ["KÜRB-ACT", renamed],
    ["Mol", nordic],
    ["SAMPLE FEAT GUEST", compound],
    ["«ПРИМЕР»", cyrillic],
    ["Пример \u2764\ufe0f", cyrillic],
  ]) {
    assert.deepEqual(reviewedLineupNameConflicts([name], stored), [{ name, artists: [owner] }]);
    await assert.rejects(createdSlugs([name], stored), /nearly matches/, name);
  }
  assert.deepEqual(await createdSlugs(["MÅL"], stored), ["mal"]);
});

test("a name without a letter or digit in any script is not an artist", async () => {
  // The second name is an emoji that ends with an invisible combining mark.
  for (const name of ["???", "\u2764\ufe0f"]) {
    assert.deepEqual(reviewedLineupNameConflicts([name], []), [{ name, artists: [] }]);
    await assert.rejects(createdSlugs([name]), /Cannot derive artist slug/);
  }
});

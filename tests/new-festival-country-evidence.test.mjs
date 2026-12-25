import assert from "node:assert/strict";
import test from "node:test";
import { checkNewFestival } from "../lib/submission-new-festival.ts";

const officialUrl = "https://sample-fest.example.test/";
const emptyCatalogue = {
  $executeRaw: async () => 1,
  festival: { findMany: async () => [] },
  festivalSubmission: { findMany: async () => [] },
};
async function refusal(countryCode, countryName) {
  const { refused } = await checkNewFestival(
    emptyCatalogue,
    { officialUrl, editionYear: 2027 },
    {
      slug: "sample-fest",
      name: "Sample Fest",
      countryCode,
      firstOfCountry: true,
      officialUrl,
      evidenceUrl: officialUrl,
      excerpt: `Sample Fest 2027, ${countryName}.`,
    },
  );
  return refused;
}

test("the excerpt may name the country in a language of this country", async () => {
  for (const [code, name] of [
    ["EE", "Eesti"],
    ["LT", "Lietuva"],
    ["LV", "LATVIJA"],
    ["ES", "España".normalize("NFD")],
    ["GR", "Ελλάδα"],
    // Greek capitals have no accents, and the Turkish capital İ is not I.
    ["GR", "ΕΛΛΑΔΑ"],
    ["TR", "TÜRKİYE"],
    // Several main languages.
    ["BE", "België"],
    ["BE", "Belgique"],
    ["CH", "Suisse"],
    ["CH", "Svizzera"],
    ["FI", "Suomi"],
    ["FI", "Finland"],
    // The languages of the site stay valid everywhere.
    ["EE", "Estland"],
    ["EE", "Эстония"],
  ])
    assert.equal(await refusal(code, name), undefined, `${code} ${name}`);
});

test("the name of another country or a part of a word is no evidence", async () => {
  for (const [code, name] of [
    ["LV", "Eesti"],
    ["EE", "Latvija"],
    ["EE", "Eestikeelne"],
    ["FR", "Belgique"],
    ["BE", "Nederland"],
    ["SK", "Slovenija"],
    // Correct for Estonia, but in a language that is neither its own nor one of the site.
    ["EE", "Viro"],
  ])
    assert.equal(await refusal(code, name), "evidenceCountry", `${code} ${name}`);
});

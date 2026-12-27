import assert from "node:assert/strict";
import test from "node:test";
import { checkNewFestival } from "../lib/submission-new-festival.ts";

const officialUrl = "https://sample-fest.example.test/";
const emptyCatalogue = {
  $executeRaw: async () => 1,
  festival: { findMany: async () => [] },
  festivalSubmission: { findMany: async () => [] },
};
async function refusal(countryCode, countryName, evidence = {}) {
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
      ...evidence,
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

test("official passages name the country with its short name or in the event data", async () => {
  for (const [countryCode, name, city, excerpt] of [
    [
      "GB",
      "ArcTanGent",
      "Moreton-in-Marsh",
      "ArcTanGent is a festival that aims to celebrate and elevate radically innovative contemporary music. " +
        "[…] The festival takes place on 18th – 21st August 2027 on the idyllic Todenham Manor Farm in " +
        "Moreton-in-Marsh, UK.",
    ],
    [
      "CZ",
      "Metalfest Open Air",
      "Plzeň",
      "METALFEST OPEN AIR 2027 – 11. - 13. 6. 2027 – PLZEŇ, Amfiteátr Lochotín […] V ČR se tato velkolepá " +
        "oslava uskuteční v červnu 2027 na 16. ročníku mezinárodního metalového festivalu METALFEST OPEN AIR!",
    ],
    [
      "DE",
      "Taubertal-Festival",
      "Rothenburg ob der Tauber",
      "Taubertal-Festival 2027 in Rothenburg ob der Tauber […] Rothenburg ob der Tauber / " +
        '5. bis 8. August 2027 […] "addressRegion":"Bayern","addressCountry":"DE"',
    ],
  ])
    assert.equal(await refusal(countryCode, "", { name, city, excerpt }), undefined, name);
});

test("a short name counts as a whole word, and a code only in quoted event data", async () => {
  for (const [code, name] of [
    ["GB", "(UK)"],
    ["CZ", "v ČR".normalize("NFD")],
    ["US", "USA"],
    ["AT", '"addressCountry" : "AT"'],
    ["GR", '"addressCountry":{"@type":"Country","name":"GR"}'],
  ])
    assert.equal(await refusal(code, name), undefined, `${code} ${name}`);

  for (const [code, name] of [
    ["GB", "sample-fest.co.uk"],
    ["GB", "UKULELE"],
    // The code of the Ukrainian language.
    ["UA", "UK"],
    ["CZ", "CR"],
    ["CZ", "čr"],
    ["CZ", "AČR"],
    ["SK", "ČR"],
    // Short forms with several meanings and bare codes.
    ["SK", "SR"],
    ["US", "CONTACT US"],
    ["GB", "UND DU"],
    ["DE", "DE"],
    ["IT", "IT"],
    ["AT", "AT"],
    ["BE", "BE"],
    ["NL", "NL"],
    ["NO", "NO"],
    ["DE", '"addressCountry":"AT"'],
    ["DE", '"addressCountry":"DEU"'],
    ["DE", '"addressRegion":"DE"'],
    ["DE", '"addressCountry":{"@type":"Country"},"name":"DE"'],
    ["DE", "addressCountry: DE"],
  ])
    assert.equal(await refusal(code, name), "evidenceCountry", `${code} ${name}`);
});

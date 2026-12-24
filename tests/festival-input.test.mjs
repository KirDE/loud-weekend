import assert from "node:assert/strict";
import test from "node:test";
import { countryList } from "../lib/country-names.ts";
import { isFestivalLink, parseCoordinates } from "../lib/festival-input.ts";

test("a festival link is a complete http or https address without credentials", () => {
  const address = "https://festival.example.test/";
  const longest = address + "a".repeat(2048 - address.length);
  for (const link of [address, "HTTP://festival.example.test", ` ${address}?a=1#b `, longest])
    assert.ok(isFestivalLink("officialUrl", link), link);
  for (const link of [
    "www.festival.example.test",
    "festival",
    "//festival.example.test/",
    "/festivals/example/",
    "https:festival.example.test",
    "https://",
    "ftp://festival.example.test/",
    "mailto:office@festival.example.test",
    "javascript:alert(1)",
    "https://editor@festival.example.test/",
    "https://editor:secret@festival.example.test/",
    `${address} ${address}`,
    `${longest}a`,
    [address],
  ])
    for (const field of ["officialUrl", "ticketsUrl"])
      assert.equal(isFestivalLink(field, link), false, String(link));
});

test("only the ticket link may be empty", () => {
  for (const empty of ["", "  ", null]) {
    assert.equal(isFestivalLink("ticketsUrl", empty), true);
    assert.equal(isFestivalLink("officialUrl", empty), false);
  }
});

test("coordinates are a latitude and a longitude, or unknown", () => {
  assert.deepEqual(parseCoordinates(" -33.9, 151 "), { latitude: -33.9, longitude: 151 });
  for (const empty of ["", "  ", null]) assert.equal(parseCoordinates(empty), null);
  for (const value of [
    "Vienna",
    "48.2",
    "48,2, 16,4",
    "91, 16",
    "48, 181",
    "1, 2, 3",
    48,
    undefined,
  ])
    assert.equal(parseCoordinates(value), undefined, String(value));
});

test("the country list has one current code for each stored country name", () => {
  const countries = countryList("en");
  const codes = Object.fromEntries(countries.map(({ code, name }) => [name, code]));
  assert.equal(Object.keys(codes).length, countries.length);
  assert.deepEqual([codes.Germany, codes["United Kingdom"], codes.Czechia], ["DE", "GB", "CZ"]);
  assert.ok(!("European Union" in codes) && !("Unknown Region" in codes));
  const german = countryList("de").map(({ name }) => name);
  assert.ok(german.indexOf("Österreich") < german.indexOf("Polen"));
});

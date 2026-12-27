import assert from "node:assert/strict";
import test from "node:test";
import { countryList } from "../lib/country-names.ts";
import {
  isFestivalLink,
  isRemovalNotice,
  parseCoordinates,
  removedActs,
} from "../lib/festival-input.ts";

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

test("a set list link is the page of a festival on setlist.fm", () => {
  const page = "https://www.setlist.fm/festivals/example-fest-1a2b3c4d.html";
  assert.equal(isFestivalLink("setlistUrl", ` ${page} `), true);
  for (const link of [
    "https://harbour.example.test/",
    page.replace("https:", "http:"),
    page.replace("www.setlist.fm", "www.setlist.fm.example.test"),
    page.replace("www.setlist.fm", "editor@www.setlist.fm"),
    page.replace("/festivals/", "/festival/2027/"),
    `${page}?page=2`,
    "https://www.setlist.fm/search?query=example",
    "https://www.setlist.fm/festivals/",
    [page],
  ])
    assert.equal(isFestivalLink("setlistUrl", link), false, String(link));
});

test("only the official link is required", () => {
  for (const empty of ["", "  ", null]) {
    assert.equal(isFestivalLink("ticketsUrl", empty), true);
    assert.equal(isFestivalLink("setlistUrl", empty), true);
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

test("an act leaves a list only when no spelling of its name is left", () => {
  const stored = ["Night’s Edge", "One Act, One Billing", "Withdrawn"];
  assert.deepEqual(removedActs(stored, [" night's edge ", "One Act, One Billing"]), ["Withdrawn"]);
  assert.deepEqual(removedActs(stored, ["New Act", ...stored].reverse()), []);
  assert.deepEqual(removedActs(stored, ["One Act", "One Billing", stored[0], "Withdrawn 2"]), [
    "One Act, One Billing",
    "Withdrawn",
  ]);
});

test("removed acts need a page of the same festival site", () => {
  const official = "https://www.festival.example.test/2027/";
  for (const page of [
    " https://festival.example.test/news/cancelled/ ",
    "http://news.festival.example.test/?id=5#act",
  ])
    assert.ok(isRemovalNotice(page, official), page);
  for (const page of [
    undefined,
    "",
    "festival.example.test/news/",
    "https://other.example.test/news/",
    "https://festival.example.test.other.test/news/",
    "https://editor@festival.example.test/news/",
  ])
    assert.equal(isRemovalNotice(page, official), false, String(page));
});

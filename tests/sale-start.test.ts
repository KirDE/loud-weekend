import assert from "node:assert/strict";
import test from "node:test";
import { publicSaleStart } from "../lib/catalog/sale-start.ts";

test("an announced sale start ends with its day at the festival", () => {
  const opensOn = "2027-03-24";
  const read = (countryCode: string, now: string) => {
    const sourceUrl = "https://sale.example.test/tickets";
    const row = { opensOn, opensAt: null, sourceUrl, checkedOn: "2026-12-27" };
    return publicSaleStart(
      { countryCode, officialUrl: "https://sale.example.test/" },
      row,
      new Date(now),
    );
  };
  for (const [countryCode, last, over] of [
    ["CH", "2027-03-24T22:59:00Z", "2027-03-24T23:00:00Z"],
    ["FI", "2027-03-24T21:59:00Z", "2027-03-24T22:00:00Z"],
    // The Canary Islands and the Azores end the day after the mainland.
    ["ES", "2027-03-24T23:59:00Z", "2027-03-25T00:00:00Z"],
    ["PT", "2027-03-25T00:59:00Z", "2027-03-25T01:00:00Z"],
    ["XK", "2027-03-24T23:59:00Z", "2027-03-25T00:00:00Z"],
  ]) {
    assert.equal(read(countryCode, last)?.opensOn, "2027-03-24", countryCode);
    assert.equal(read(countryCode, over), undefined, countryCode);
  }
});

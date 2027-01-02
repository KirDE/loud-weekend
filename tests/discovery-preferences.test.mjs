import assert from "node:assert/strict";
import test from "node:test";
import {
  activePanelFilters,
  defaultDiscoveryPreferences,
  isDefaultDiscovery,
} from "../lib/discovery-preferences.ts";

const panel = (patch) => activePanelFilters({ ...defaultDiscoveryPreferences, ...patch });

test("the panel button counts each filter of the panel once", () => {
  assert.equal(panel({}), 0);
  for (const patch of [
    { dateFrom: "2027-06-01" },
    { dateTo: "2027-06-30" },
    { dateFrom: "2027-06-01", dateTo: "2027-06-30" },
    { maxDays: "3" },
    { weekendOnly: true },
    { announcedOnly: true },
    { ticketsOnly: true },
    { maxDistance: "500" },
    { artistSelection: ["first-artist", "second-artist"], artistMatch: "any" },
  ])
    assert.equal(panel(patch), 1, JSON.stringify(patch));
  assert.equal(panel({ dateFrom: "2027-06-01", weekendOnly: true, artistSelection: ["a"] }), 3);
});

test("the panel button leaves out the filter row and an origin without a distance", () => {
  const customOrigin = { name: "Sample City", countryCode: "DE", latitude: 50, longitude: 10 };
  const row = { query: "rock", country: "DE", month: "06", genre: "rock", sort: "name" };
  assert.equal(panel({ ...row, origin: "cologne", customOrigin, artistSelection: [] }), 0);
});

test("clearing is offered for every change, not for the default filters", () => {
  const isDefault = (patch) => isDefaultDiscovery({ ...defaultDiscoveryPreferences, ...patch });
  // Removing the last artist leaves an empty selection behind.
  for (const patch of [{}, { artistSelection: [], artistMatch: "any" }])
    assert.equal(isDefault(patch), true);
  for (const patch of [
    { query: "rock" },
    { country: "DE" },
    { month: "06" },
    { genre: "rock" },
    { sort: "name" },
    { origin: "cologne" },
    { customOrigin: { name: "Sample City", countryCode: "DE", latitude: 50, longitude: 10 } },
    { weekendOnly: true },
  ])
    assert.equal(isDefault(patch), false, JSON.stringify(patch));
});

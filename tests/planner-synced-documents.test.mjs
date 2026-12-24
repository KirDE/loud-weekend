import assert from "node:assert/strict";
import test from "node:test";
import {
  mergePlannerState,
  parsePlannerState,
  rebaseBrowserPlanner,
} from "../lib/planner-storage.ts";

const plans = { id: "plans-document", payload: { attendance: { account: "going" } } };
const favorites = { id: "favorites-document", payload: { favoriteFestivals: ["account"] } };
const planner = (fields) => parsePlannerState(JSON.stringify(fields));

test("account copies known to this browser are stored with its plan", () => {
  const current = planner({ syncedDocuments: { plans } });
  assert.deepEqual(current.syncedDocuments, { plans });
  assert.deepEqual(mergePlannerState(current, { syncedDocuments: { favorites } }).syncedDocuments, {
    plans,
    favorites,
  });
  assert.equal(Object.hasOwn(planner({}), "syncedDocuments"), false);
  assert.deepEqual(planner({ syncedDocuments: "damaged" }).syncedDocuments, {});
});

test("rebasing unsaved edits on another tab's plan forgets the known account copies", () => {
  const base = planner({ syncedDocuments: { plans } });
  const local = planner({ favoriteFestivals: ["unsaved"], syncedDocuments: { plans } });
  const stored = planner({ favoriteArtists: ["other-tab"], syncedDocuments: { plans } });
  const rebased = rebaseBrowserPlanner(base, local, stored);
  assert.deepEqual(rebased.favoriteFestivals, ["unsaved"]);
  assert.deepEqual(rebased.favoriteArtists, ["other-tab"]);
  assert.equal(rebased.syncedDocuments, undefined);
});

test("a merge that exceeds a limit does not count as having the account copy", () => {
  const estimate = { currency: "EUR", people: 1, nights: 1, days: 1 };
  const budgets = (prefix, length) =>
    Object.fromEntries(Array.from({ length }, (_, index) => [`${prefix}-${index}:2027`, estimate]));
  const artists = (prefix, length) => Array.from({ length }, (_, index) => `${prefix}-${index}`);
  const known = (kind) => ({ syncedDocuments: { plans, [kind]: { id: kind, payload: {} } } });
  const expected = planner({});

  const account = { tripBudgets: budgets("account", 100), ...known("budgets") };
  const edited = planner({ tripBudgets: budgets("new", 1) });
  const merged = mergePlannerState(expected, account, expected);
  assert.deepEqual(merged.syncedDocuments, account.syncedDocuments);
  const overBudget = mergePlannerState(edited, account, expected);
  assert.deepEqual(overBudget.tripBudgets, edited.tripBudgets);
  assert.deepEqual(overBudget.syncedDocuments, { plans });

  const excluded = { playlistExcludedArtists: artists("account", 5000), ...known("collections") };
  const overExclusions = mergePlannerState(
    planner({ playlistExcludedArtists: ["new"] }),
    excluded,
    expected,
  );
  assert.deepEqual(overExclusions.playlistExcludedArtists, ["new"]);
  assert.deepEqual(overExclusions.syncedDocuments, { plans });
});

test("an edit made while account data loads keeps every other account value", () => {
  const budget = (ticket) => ({ currency: "EUR", people: 1, nights: 1, days: 1, ticket });
  const origin = (name) => ({ name, countryCode: "DE", latitude: 50, longitude: 10 });
  const device = {
    tripBudgets: { "edited:2027": budget(100), "unedited:2027": budget(100) },
    savedFilters: { query: "", artistSelection: ["first"], customOrigin: origin("Old") },
  };
  const account = planner({
    tripBudgets: { "edited:2027": budget(100), "unedited:2027": budget(900) },
    savedFilters: { artistSelection: ["first", "second"], customOrigin: origin("New") },
  });
  // Another tab's edit reaches this tab as a newly parsed snapshot.
  const current = planner({
    tripBudgets: { ...device.tripBudgets, "edited:2027": budget(500) },
    savedFilters: { ...device.savedFilters, query: "edited" },
  });
  const merged = mergePlannerState(current, account, planner(device));
  assert.deepEqual(merged.tripBudgets, {
    "edited:2027": budget(500),
    "unedited:2027": budget(900),
  });
  assert.equal(merged.savedFilters.query, "edited");
  assert.deepEqual(merged.savedFilters.artistSelection, ["first", "second"]);
  assert.deepEqual(merged.savedFilters.customOrigin, origin("New"));
});

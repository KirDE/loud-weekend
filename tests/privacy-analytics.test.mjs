import assert from "node:assert/strict";
import test from "node:test";
import {
  analyticsAllowed,
  setAnalyticsPreference,
  pageViewPayload,
  privacySignalEnabled,
  sendPrivacyPageView,
} from "../lib/privacy-analytics.mjs";
const documentLike = (lang = "en") => ({ documentElement: { lang } });

const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key) => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
  },
});
test.beforeEach(() => setAnalyticsPreference(false));

test("analytics require an explicit choice and stop after revocation", (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  const options = {
    endpoint: "/api/analytics/page-view/",
    pathname: "/",
    document: documentLike(),
    navigator: {},
  };
  assert.equal(analyticsAllowed(), false);
  assert.equal(sendPrivacyPageView(options), false);
  setAnalyticsPreference(true);
  assert.equal(sendPrivacyPageView(options), true);
  setAnalyticsPreference(false);
  assert.equal(sendPrivacyPageView(options), false);
  assert.equal(mock.mock.callCount(), 1);
});

test("analytics is disabled without an endpoint", () => {
  let sent = 0;
  assert.equal(
    sendPrivacyPageView({
      endpoint: "",
      pathname: "/",
      document: documentLike(),
      navigator: {
        sendBeacon: () => {
          sent += 1;
        },
      },
    }),
    false,
  );
  assert.equal(sent, 0);
});
test("DNT and Global Privacy Control suppress analytics", () => {
  assert.equal(privacySignalEnabled({ doNotTrack: "1" }), true);
  assert.equal(privacySignalEnabled({ doNotTrack: "0", globalPrivacyControl: true }), true);
});
test("payload contains only a normalized path and supported locale", () => {
  assert.deepEqual(pageViewPayload("/de/festivals/wacken?secret=yes#day", documentLike("ru")), {
    path: "/de/festivals/wacken",
    locale: "de",
  });
  assert.deepEqual(pageViewPayload("https://other.test/private", documentLike("ru-RU")), {
    path: "/",
    locale: "ru",
  });
});
test("distinct paths send only the minimized payload with no credentials or referrer", (t) => {
  setAnalyticsPreference(true);
  const mock = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  for (const pathname of ["/", "/festivals?private=yes#fragment"]) {
    sendPrivacyPageView({
      endpoint: "/api/analytics/page-view/",
      pathname,
      navigator: {},
      document: documentLike(),
    });
  }
  const options = mock.mock.calls.map((call) => call.arguments[1]);
  assert.deepEqual(
    options.map((option) => JSON.parse(option.body)),
    [
      { path: "/", locale: "en" },
      { path: "/festivals", locale: "en" },
    ],
  );
  assert.equal(
    options.every((option) => option.credentials === "omit"),
    true,
  );
  assert.equal(
    options.every((option) => option.referrerPolicy === "no-referrer"),
    true,
  );
});

test("share token pages never send analytics, with locale or base-path prefixes", (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  setAnalyticsPreference(true);
  for (const pathname of ["/share/private/", "/de/share/private/", "/demo/ru/share/private/"]) {
    assert.equal(
      sendPrivacyPageView({
        endpoint: "/analytics",
        pathname,
        navigator: {},
        document: documentLike("en"),
      }),
      false,
    );
  }
  assert.equal(mock.mock.callCount(), 0);
});

test("a successful local withdrawal honors explicit consent later saved in another tab", () => {
  assert.equal(setAnalyticsPreference(true), true);
  assert.equal(setAnalyticsPreference(false), true);
  assert.equal(analyticsAllowed(), false);
  storage.set("lw-analytics-consent-v1", "yes");
  assert.equal(analyticsAllowed(), true);
  storage.delete("lw-analytics-consent-v1");
  assert.equal(analyticsAllowed(), false);
});

test("a failed withdrawal suppresses analytics even if old consent is still readable", (t) => {
  assert.equal(setAnalyticsPreference(true), true);
  t.mock.method(globalThis.localStorage, "removeItem", () => {
    throw new Error("storage write unavailable");
  });
  assert.equal(setAnalyticsPreference(false), false);
  assert.equal(storage.get("lw-analytics-consent-v1"), "yes");
  assert.equal(analyticsAllowed(), false);
});

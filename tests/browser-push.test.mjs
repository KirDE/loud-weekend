import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  enableAfterEnds,
  endBrowserPush,
  findPushEndpoint,
  pushEndpoint,
} from "../lib/browser-push.ts";

const endpoint = "https://fcm.googleapis.com/wp/test";
const silent = () => new Promise(() => {});
const fails = () => Promise.reject(new Error("The push function of the browser failed."));

/** The result of a call, or "waiting" if it has none yet. */
const now = (call) => Promise.race([call, setImmediate("waiting")]);

/** The lock of one browser: ends share it, and enabling push waits for the ends before it. */
function createLocks() {
  const held = [];
  return {
    request(_name, { mode, signal }, work) {
      const aborted = new Promise((_resolve, reject) =>
        signal?.addEventListener("abort", () => reject(signal.reason)),
      );
      const before = mode === "shared" ? [] : [...held];
      const result = Promise.race([Promise.allSettled(before), aborted]).then(work);
      held.push(result);
      return result;
    },
  };
}

/** Opens a browser with push. `answers` replaces single functions of its push API. */
function openBrowser(t, answers = {}) {
  const state = { subscribed: true, shownAlerts: 1 };
  const api = {
    getRegistration: async () => ({
      pushManager: { getSubscription: () => api.getSubscription() },
      getNotifications: () => api.getNotifications(),
    }),
    getNotifications: async () => [{ close: () => (state.shownAlerts = 0) }],
    getSubscription: async () => state.subscribed && { endpoint, unsubscribe: api.unsubscribe },
    unsubscribe: async () => {
      state.subscribed = false;
    },
    ...answers,
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const browser = { serviceWorker: api, locks: createLocks() };
  t.mock.getter(globalThis, "navigator", () => browser);
  return state;
}

test("push is enabled again only after a late end is over", async (t) => {
  const registration = Promise.withResolvers();
  const state = openBrowser(t, { getRegistration: () => registration.promise });
  const ended = endBrowserPush();
  t.mock.timers.tick(3_000);
  assert.equal(await now(ended), false);
  const enable = async () => (state.subscribed = true);
  // The lock belongs to the browser, so the end can also come from another tab.
  const tooEarly = enableAfterEnds(enable).catch(({ name }) => name);
  assert.equal(await now(tooEarly), "waiting");
  t.mock.timers.tick(3_000);
  assert.equal(await now(tooEarly), "AbortError");
  const enabled = enableAfterEnds(enable);

  registration.resolve({
    pushManager: { getSubscription: () => navigator.serviceWorker.getSubscription() },
    getNotifications: async () => [],
  });
  await enabled;
  await setImmediate();
  assert.equal(state.subscribed, true);
});

test("a silent push function holds nobody back for more than three seconds", async (t) => {
  for (const [name, address] of Object.entries({
    getRegistration: undefined,
    getSubscription: undefined,
    unsubscribe: endpoint,
    getNotifications: endpoint,
  }))
    await t.test(name, async (t) => {
      openBrowser(t, { [name]: silent });
      const [told, ended] = [pushEndpoint(), endBrowserPush()];
      t.mock.timers.tick(2_999);
      assert.equal(await now(ended), "waiting");
      t.mock.timers.tick(1);
      assert.equal(await now(told), address);
      assert.equal(await now(ended), false);
    });
});

test("a late address reaches the settings, where nothing waits for it", async (t) => {
  const late = () => new Promise((resolve) => setTimeout(resolve, 3_001, { endpoint }));
  openBrowser(t, { getSubscription: late });
  const [address, inTime] = [findPushEndpoint(), pushEndpoint()];
  assert.equal(await now(address), "waiting");
  t.mock.timers.tick(3_000);
  assert.equal(await now(inTime), undefined);
  assert.equal(await now(address), "waiting");
  t.mock.timers.tick(1);
  assert.equal(await now(address), endpoint);
});

test("push has ended only if the browser confirms it", async (t) => {
  await t.test("a working browser", async (t) => {
    const state = openBrowser(t);
    assert.equal(await pushEndpoint(), endpoint);
    assert.equal(await endBrowserPush(), true);
    assert.deepEqual(state, { subscribed: false, shownAlerts: 0 });
    assert.equal(await pushEndpoint(), undefined);
    assert.equal(await endBrowserPush(), true);
  });
  await t.test("alerts that outlived their subscription", async (t) => {
    const state = openBrowser(t);
    state.subscribed = false;
    assert.equal(await endBrowserPush(), true);
    assert.equal(state.shownAlerts, 0);
  });
  await t.test("a browser without push", async (t) => {
    t.mock.getter(globalThis, "navigator", () => ({}));
    assert.equal(await endBrowserPush(), true);
  });
  for (const name of ["getRegistration", "getSubscription", "unsubscribe"])
    await t.test(`${name} fails`, async (t) => {
      openBrowser(t, { [name]: fails });
      assert.equal(await endBrowserPush(), false);
    });
  await t.test("the check after the end fails", async (t) => {
    const unsubscribe = async () => {};
    const getSubscription = t.mock.fn(fails);
    getSubscription.mock.mockImplementationOnce(async () => ({ endpoint, unsubscribe }));
    openBrowser(t, { getSubscription });
    assert.equal(await endBrowserPush(), false);
    assert.equal(getSubscription.mock.callCount(), 2);
  });
});

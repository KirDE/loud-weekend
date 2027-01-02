// `navigator.serviceWorker.ready` would wait forever without a registered worker.
const worker = async () => navigator.serviceWorker?.getRegistration();

/** Push functions of a browser may never answer. No action waits for them longer than three seconds. */
const answerInTime = <T>(answer: Promise<T>) =>
  Promise.race([answer, new Promise<undefined>((resolve) => setTimeout(resolve, 3_000))]);

/**
 * The address of this browser at its push service. `undefined` if push is off here or the lookup failed.
 * The answer can be late or never come, so an action uses `pushEndpoint` instead.
 */
export const findPushEndpoint = () =>
  worker()
    .then((registration) => registration?.pushManager?.getSubscription())
    .then((subscription) => subscription?.endpoint)
    .catch(() => undefined);

/** The same address for an action that must not wait. `undefined` also if the browser does not tell it in time. */
export const pushEndpoint = () => answerInTime(findPushEndpoint());

/**
 * All tabs share one subscription. Ends may overlap, but push is enabled only while none of them is under way.
 * So a late end that nobody waits for any more cannot remove a subscription that is enabled after it.
 */
const withLock = <T>(options: LockOptions, work: () => Promise<T>): Promise<T> =>
  navigator.locks ? navigator.locks.request("browser-push", options, work) : work();

/** Enables push and saves it when no tab is changing it. It fails if it has to wait longer than three seconds. */
export async function enableAfterEnds<T>(enable: () => Promise<T>) {
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), 3_000);
  try {
    return await withLock({ signal: waiting.signal }, enable);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Unsubscribes this browser and closes the alerts that it still shows. It never fails.
 * The result is true only if the browser confirmed that it has no subscription.
 */
export async function endBrowserPush() {
  const end = async () => {
    const registration = await worker();
    if (!registration) return true;
    const unsubscribe = async () => {
      const subscription = await registration.pushManager?.getSubscription();
      if (!subscription) return true;
      await subscription.unsubscribe().catch(() => undefined);
      return !(await registration.pushManager.getSubscription());
    };
    // An alert can outlive its subscription.
    const closeAlerts = async () =>
      (await registration.getNotifications()).forEach((alert) => alert.close());
    const [ended] = await Promise.allSettled([unsubscribe(), closeAlerts()]);
    return ended.status === "fulfilled" && ended.value;
  };
  return (await answerInTime(withLock({ mode: "shared" }, end).catch(() => false))) === true;
}

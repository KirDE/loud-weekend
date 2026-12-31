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
 * Unsubscribes this browser and closes the alerts that it still shows. It never fails.
 * The result is true only if the browser confirmed that it has no subscription.
 */
export async function endBrowserPush() {
  const end = async () => {
    const registration = await worker();
    const subscription = await registration?.pushManager?.getSubscription();
    if (!registration || !subscription) return true;
    await Promise.allSettled([
      subscription.unsubscribe(),
      registration.getNotifications().then((shown) => shown.forEach((alert) => alert.close())),
    ]);
    return !(await registration.pushManager.getSubscription());
  };
  return (await answerInTime(end().catch(() => false))) === true;
}

// `navigator.serviceWorker.ready` would wait forever without a registered worker.
const worker = async () => navigator.serviceWorker?.getRegistration();

/** The address of this browser at its push service, if push is on here. */
export const pushEndpoint = () =>
  worker()
    .then((registration) => registration?.pushManager?.getSubscription())
    .then((subscription) => subscription?.endpoint)
    .catch(() => undefined);

/**
 * Unsubscribes this browser and closes the alerts that it still shows. It never fails, and a silent push
 * service costs at most three seconds. Read `pushEndpoint` again to know whether push has ended.
 */
export async function endBrowserPush() {
  const end = async () => {
    const registration = await worker();
    const subscription = await registration?.pushManager?.getSubscription();
    if (!registration || !subscription) return;
    await Promise.allSettled([
      subscription.unsubscribe(),
      registration.getNotifications().then((shown) => shown.forEach((alert) => alert.close())),
    ]);
  };
  const limit = new Promise((resolve) => setTimeout(resolve, 3_000));
  await Promise.race([end().catch(() => undefined), limit]);
}

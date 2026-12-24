/** After this time a read no longer holds up the others, for example when its connection was lost. */
const STUCK_READ_MS = 8_000;

/**
 * Runs reads one at a time. Callers that ask for the same key while another read runs share the next one.
 * That read starts after they asked, so sharing never returns data older than the request.
 */
export function createReadQueue<Result>(stuckReadMs = STUCK_READ_MS) {
  const waiting = new Map<string, Promise<Result>>();
  let idle: Promise<void> = Promise.resolve();
  return (key: string, read: () => Promise<Result>): Promise<Result> => {
    const shared = waiting.get(key);
    if (shared) return shared;
    const previous = idle;
    const { promise, resolve: finish } = Promise.withResolvers<void>();
    idle = promise;
    const result = previous.then(async () => {
      waiting.delete(key);
      const stuck = setTimeout(finish, stuckReadMs);
      try {
        return await read();
      } finally {
        clearTimeout(stuck);
        finish();
      }
    });
    waiting.set(key, result);
    return result;
  };
}

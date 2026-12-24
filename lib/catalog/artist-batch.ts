/**
 * Works through a catalogue of any size in bounded runs, oldest check first and never-checked
 * artists before all others. It knows no provider: the caller decides which artists are due,
 * sends the requests and keeps `failedChecks()` for the next run.
 */
export function artistBatch<T extends { id: string }>({
  artists,
  checkedAt,
  failedChecks = {},
  maxRequests,
}: {
  artists: T[];
  /** Time of the last stored observation. */
  checkedAt: (artist: T) => Date | null | undefined;
  /** Result of `failedChecks()` in the previous run. */
  failedChecks?: Record<string, string>;
  maxRequests: number;
}) {
  const ids = new Set(artists.map(({ id }) => id));
  const failed = new Map(Object.entries(failedChecks).filter(([id]) => ids.has(id)));
  const lastCheck = (artist: T) =>
    Math.max(checkedAt(artist)?.getTime() ?? 0, Date.parse(failed.get(artist.id) ?? "") || 0);
  let requests = 0;
  return {
    artists: artists.toSorted((a, b) => lastCheck(a) - lastCheck(b)),
    /** Counts one request, or returns false when this run has reached its limit. */
    startRequest({ id }: T, at: Date) {
      if (requests >= maxRequests) return false;
      requests++;
      // Counts as failed until the caller stores an observation. Otherwise artists that never
      // succeed would stay the oldest ones and could fill every batch.
      failed.set(id, at.toISOString());
      return true;
    },
    stored({ id }: T) {
      failed.delete(id);
    },
    /** Last request time of each artist whose latest check stored no observation. */
    failedChecks: () => Object.fromEntries(failed),
  };
}

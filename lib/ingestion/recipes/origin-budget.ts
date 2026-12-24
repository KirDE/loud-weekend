export const RECIPE_ACQUISITION_MS = 20_000;
/** One wrong Retry-After header must not stop an official website for longer than this. */
export const MAX_ORIGIN_PAUSE_MS = 7 * 86_400_000;

type Denied = { reason: "originBusy" } | { reason: "originPaused"; retryAt: number };

export type RecipeOriginBudget = (
  origin: string,
) => Promise<Denied | { finish: (retryAfter?: string | null) => Promise<boolean> }>;

export function recipeOriginRetryAt(value: string | null, now: number): number {
  const minimum = now + 1_000;
  const maximum = now + MAX_ORIGIN_PAUSE_MS;
  if (value !== null && /^\d+$/.test(value)) {
    return Math.max(minimum, Math.min(maximum, now + Number(value) * 1_000));
  }
  const date = value?.endsWith(" GMT") ? Date.parse(value) : NaN;
  return Number.isFinite(date) ? Math.max(minimum, Math.min(maximum, date)) : now + 30_000;
}

/** Fixture-only. Native workers use the PostgreSQL implementation. */
export function createLocalRecipeOriginBudget(now: () => number): RecipeOriginBudget {
  const active = new Set<string>();
  const pauses = new Map<string, number>();
  return async (origin) => {
    const time = now();
    for (const [key, until] of pauses) if (time >= until) pauses.delete(key);
    const retryAt = pauses.get(origin);
    if (retryAt !== undefined) return { reason: "originPaused", retryAt };
    if (active.has(origin)) return { reason: "originBusy" };
    active.add(origin);
    return {
      async finish(retryAfter) {
        if (retryAfter !== undefined) {
          pauses.set(origin, recipeOriginRetryAt(retryAfter, now()));
        }
        active.delete(origin);
        return true;
      },
    };
  };
}

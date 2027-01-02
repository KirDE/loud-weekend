/**
 * The time limit of public catalogue transactions. It also counts the time in which this process renders
 * other pages. In a burst that is more than the default of five seconds.
 */
export const catalogReadLimits = { timeout: 15_000 };

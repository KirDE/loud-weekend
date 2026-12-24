/**
 * Transaction limits of public catalogue reads. Both also count the time in which this process renders other
 * pages. In a burst that is more than Prisma's defaults of two seconds to start and five seconds to finish.
 */
export const catalogReadLimits = { maxWait: 10_000, timeout: 15_000 };

import type { Prisma } from "@prisma/client";

/**
 * Locks the account and returns the session, unless it has ended. Sign-out and everything that a session
 * adds to the account wait for each other here, so nothing is added for a browser that is signed out.
 * The lock lets a new row refer to the account. Otherwise a sign-in method that is added at the same time
 * after a lock of its session would wait in the opposite order.
 */
export async function lockSession(
  transaction: Prisma.TransactionClient,
  { id, userId }: { id: string; userId: string },
) {
  await transaction.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
  return transaction.session.findFirst({ where: { id, userId, expiresAt: { gt: new Date() } } });
}

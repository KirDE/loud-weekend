import type { DatabaseReader } from "./database";

/**
 * Locks the account and returns the session, unless it has ended. Sign-out and everything that a session
 * adds to the account wait for each other here, so nothing is added for a browser that is signed out.
 * The lock lets a new row refer to the account. Otherwise a sign-in method that is added at the same time
 * after a lock of its session would wait in the opposite order.
 */
export async function lockSession(
  transaction: DatabaseReader,
  { id, userId }: { id: string; userId: string },
) {
  const { Session, User } = transaction.orm.public;
  await User.where({ id: userId }).select("id").forNoKeyUpdate().first();
  return Session.where({ id, userId })
    .where((session) => session.expiresAt.gt(new Date()))
    .first();
}

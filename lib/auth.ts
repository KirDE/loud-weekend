import { cookies } from "next/headers";
import { cache } from "react";
import { database } from "@/lib/database";
import { OPERATOR_ID } from "@/lib/admin-operator-identity";
import { isLanguage, LANGUAGE_KEY } from "@/lib/language-preference";
import { lockSession } from "@/lib/session-lock";
import { newSessionToken, SESSION_COOKIE, sessionTokenHash } from "@/lib/session-token";

export { SESSION_COOKIE };
const SESSION_DAYS = 30;

export async function createSession(userId: string) {
  if (userId === OPERATOR_ID) throw new Error("Operator identity requires an operator session.");
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  // The operator command removes its own expired sessions. A plain subquery can run again for every row,
  // and then the limit does not hold.
  const expired = database.raw.sql`
    WITH expired AS MATERIALIZED (
      SELECT "id" FROM "Session"
      WHERE "expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND "userId" <> ${OPERATOR_ID}
      ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "Session" WHERE "id" IN (SELECT "id" FROM expired)
  `;
  await database.execute(expired.affectedCount().build());
  await database.orm.public.Session.create({
    userId,
    tokenHash: sessionTokenHash(token),
    expiresAt,
  });
  const jar = await cookies();
  const choice = jar.get(LANGUAGE_KEY)?.value;
  // An account without a language setting takes over the choice made in this browser.
  if (isLanguage(choice))
    await database.orm.public.User.where({ id: userId, language: null }).updateAndCount({
      language: choice,
    });
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: expiresAt,
  });
}

/** The layout and the page of one request share this read. */
export const currentSession = cache(async () => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const session = await database.orm.public.Session.where({ tokenHash: sessionTokenHash(token) })
    .include("user")
    .first();
  if (!session || session.expiresAt <= new Date() || session.userId === OPERATOR_ID) return null;
  return session;
});

export async function currentUser() {
  const session = await currentSession();
  if (!session) return null;
  return {
    id: session.user.id,
    email: session.user.email,
    role: session.user.role,
    emailVerified: session.user.emailVerifiedAt !== null,
  };
}

/** Also ends push in the browser with this endpoint, if the account of the session enabled it. */
export async function destroySession(pushEndpoint?: string) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    await database.transaction(async (transaction) => {
      const { NotificationSubscription, Session } = transaction.orm.public;
      const sessions = Session.where({ tokenHash: sessionTokenHash(token) });
      const session = pushEndpoint && (await sessions.first());
      if (session) {
        await lockSession(transaction, session);
        await NotificationSubscription.where({
          channel: "WEB_PUSH",
          endpoint: pushEndpoint,
          userId: session.userId,
        }).deleteAndCount();
      }
      await sessions.deleteAndCount();
    });
  }
  jar.delete(SESSION_COOKIE);
}

import { cookies } from "next/headers";
import { cache } from "react";
import { db } from "@/lib/db";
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
  await db.$executeRaw`
    WITH expired AS MATERIALIZED (
      SELECT "id" FROM "Session"
      WHERE "expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AND "userId" <> ${OPERATOR_ID}
      ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "Session" WHERE "id" IN (SELECT "id" FROM expired)
  `;
  await db.session.create({ data: { userId, tokenHash: sessionTokenHash(token), expiresAt } });
  const jar = await cookies();
  const choice = jar.get(LANGUAGE_KEY)?.value;
  // An account without a language setting takes over the choice made in this browser.
  if (isLanguage(choice))
    await db.user.updateMany({ where: { id: userId, language: null }, data: { language: choice } });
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
  const session = await db.session.findUnique({
    where: { tokenHash: sessionTokenHash(token) },
    include: { user: true },
  });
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
    const where = { tokenHash: sessionTokenHash(token) };
    await db.$transaction(async (transaction) => {
      const session = pushEndpoint && (await transaction.session.findUnique({ where }));
      if (session) {
        await lockSession(transaction, session);
        await transaction.notificationSubscription.deleteMany({
          where: { channel: "WEB_PUSH", endpoint: pushEndpoint, userId: session.userId },
        });
      }
      await transaction.session.deleteMany({ where });
    });
  }
  jar.delete(SESSION_COOKIE);
}

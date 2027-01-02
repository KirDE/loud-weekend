import { error } from "@/lib/api";
import type { currentSession } from "@/lib/auth";
import { database, type DatabaseReader } from "@/lib/database";
import { googleOAuthConfig } from "@/lib/google-authorization";
import { lockSession } from "@/lib/session-lock";
import { recentSignInCutoff } from "@/lib/session-token";

type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;

type UserChange = Parameters<
  ReturnType<DatabaseReader["orm"]["public"]["User"]["where"]>["updateFirst"]
>[0];

class NoSignInMethodLeft extends Error {}

/**
 * Ends every session of the user but this one, and push in every browser but the one with this endpoint.
 * A browser that is signed out must not go on showing the alerts of the account.
 */
export const signOutOthers = (sessionId: string, pushEndpoint = "") =>
  ({
    sessions: (sessions) => sessions.where((row) => row.id.neq(sessionId)).deleteAll(),
    notificationSubscriptions: (subscriptions) =>
      subscriptions
        .where({ channel: "WEB_PUSH" })
        .where((row) => row.endpoint.neq(pushEndpoint))
        .deleteAll(),
  }) satisfies UserChange;

/** Refuses a session that is too old to change how the account signs in. */
export function refuseOldSession(session: Pick<Session, "createdAt">) {
  return session.createdAt < recentSignInCutoff()
    ? error("Sign out and sign in again before you change how you sign in.", 403)
    : null;
}

/** Applies one change of the sign-in methods, unless the account could not sign in afterwards. */
export async function changeSignInMethods(
  session: Session,
  change: (transaction: DatabaseReader) => Promise<unknown>,
) {
  try {
    return await database.transaction(async (transaction) => {
      // The locked account orders parallel removals, so each one sees what the other left.
      const current = await lockSession(transaction, session);
      if (!current) return error("Authentication required.", 401);
      const refused = refuseOldSession(current);
      if (refused) return refused;
      await change(transaction);
      const left = await transaction.orm.public.User.where({ id: session.userId })
        .select("passwordHash")
        .include("googleIdentity", (identity) => identity.select("createdAt"))
        .include("passkeys", (passkeys) => passkeys.count())
        .firstOrThrow();
      const google = left.googleIdentity && googleOAuthConfig();
      if (!left.passwordHash && !left.passkeys && !google) throw new NoSignInMethodLeft();
      return new Response(null, { status: 204 });
    });
  } catch (cause) {
    if (cause instanceof NoSignInMethodLeft)
      return error("The last sign-in method cannot be removed.", 409);
    throw cause;
  }
}

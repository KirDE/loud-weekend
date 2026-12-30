import type { Prisma } from "@prisma/client";
import { error } from "@/lib/api";
import type { currentSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { googleOAuthConfig } from "@/lib/google-authorization";
import { recentSignInCutoff } from "@/lib/session-token";

type Session = NonNullable<Awaited<ReturnType<typeof currentSession>>>;

class NoSignInMethodLeft extends Error {}

/**
 * Ends every session of the user but this one, and push in every browser but the one with this endpoint.
 * A browser that is signed out must not go on showing the alerts of the account.
 */
export const signOutOthers = (sessionId: string, pushEndpoint = "") =>
  ({
    sessions: { deleteMany: { id: { not: sessionId } } },
    notificationSubscriptions: {
      deleteMany: { channel: "WEB_PUSH", endpoint: { not: pushEndpoint } },
    },
  }) satisfies Prisma.UserUpdateInput;

/** Refuses a session that is too old to change how the account signs in. */
export function refuseOldSession(session: Pick<Session, "createdAt">) {
  return session.createdAt < recentSignInCutoff()
    ? error("Sign out and sign in again before you change how you sign in.", 403)
    : null;
}

/** Applies one change of the sign-in methods, unless the account could not sign in afterwards. */
export async function changeSignInMethods(
  session: Session,
  change: (transaction: Prisma.TransactionClient) => Promise<unknown>,
) {
  try {
    return await db.$transaction(async (transaction) => {
      // The locked account orders parallel removals, so each one sees what the other left.
      await transaction.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.userId} FOR UPDATE`;
      const current = await transaction.session.findFirst({
        where: { id: session.id, expiresAt: { gt: new Date() } },
      });
      if (!current) return error("Authentication required.", 401);
      const refused = refuseOldSession(current);
      if (refused) return refused;
      await change(transaction);
      const left = await transaction.user.findUniqueOrThrow({
        where: { id: session.userId },
        select: {
          passwordHash: true,
          googleIdentity: { select: { createdAt: true } },
          _count: { select: { passkeys: true } },
        },
      });
      const google = left.googleIdentity && googleOAuthConfig();
      if (!left.passwordHash && !left._count.passkeys && !google) throw new NoSignInMethodLeft();
      return new Response(null, { status: 204 });
    });
  } catch (cause) {
    if (cause instanceof NoSignInMethodLeft)
      return error("The last sign-in method cannot be removed.", 409);
    throw cause;
  }
}

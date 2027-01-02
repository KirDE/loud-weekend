import { and } from "@prisma/orm-postgres/orm-client";
import { breaksReference } from "@/lib/database-errors";
import { database } from "@/lib/database";
import type { currentSession } from "@/lib/auth";
import { recentSignInCutoff } from "@/lib/session-token";

export function accountDeletionEnabled() {
  return process.env.ACCOUNT_SELF_DELETION_ENABLED === "true";
}

export async function deleteOwnAccount(
  session: NonNullable<Awaited<ReturnType<typeof currentSession>>>,
) {
  const now = new Date();
  const cutoff = recentSignInCutoff();
  if (session.createdAt < cutoff) return "REAUTHENTICATE";
  if (session.user.role !== "USER") return "OPERATOR_REVIEW";
  try {
    // Cascades clear private product records in the same statement. Restrictive editorial FKs
    // prevent deleting historical actors, including accounts whose role was later downgraded.
    const count = await database.orm.public.User.where({ id: session.userId, role: "USER" })
      .where((user) =>
        user.sessions.some((row) =>
          and(row.id.eq(session.id), row.createdAt.gte(cutoff), row.expiresAt.gt(now)),
        ),
      )
      .deleteAndCount();
    return count === 1 ? "DELETED" : "SESSION_CHANGED";
  } catch (error) {
    if (breaksReference(error)) return "OPERATOR_REVIEW";
    throw error;
  }
}

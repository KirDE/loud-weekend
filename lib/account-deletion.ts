import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import type { currentSession } from "@/lib/auth";

const RECENT_SESSION_MS = 10 * 60 * 1000;

export function accountDeletionEnabled() {
  return process.env.ACCOUNT_SELF_DELETION_ENABLED === "true";
}

export async function deleteOwnAccount(
  session: NonNullable<Awaited<ReturnType<typeof currentSession>>>,
) {
  const now = new Date();
  const cutoff = new Date(now.getTime() - RECENT_SESSION_MS);
  if (session.createdAt < cutoff) return "REAUTHENTICATE";
  if (session.user.role !== "USER") return "OPERATOR_REVIEW";
  try {
    // Cascades clear private product records in the same statement. Restrictive editorial FKs
    // prevent deleting historical actors, including accounts whose role was later downgraded.
    const { count } = await db.user.deleteMany({
      where: {
        id: session.userId,
        role: "USER",
        sessions: { some: { id: session.id, createdAt: { gte: cutoff }, expiresAt: { gt: now } } },
      },
    });
    return count === 1 ? "DELETED" : "SESSION_CHANGED";
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003") {
      return "OPERATOR_REVIEW";
    }
    throw error;
  }
}

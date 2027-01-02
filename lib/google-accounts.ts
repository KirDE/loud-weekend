import { isOperatorEmail, OPERATOR_ID } from "./admin-operator-identity.ts";
import type { Database } from "./database.ts";
import { isDuplicate } from "./database-errors.ts";

type GoogleClaims = { subject: string; email: string };

export class GoogleAccountConflict extends Error {
  constructor() {
    super("Google identity could not be attached to this account.");
  }
}

function translateConflict(error: unknown): never {
  if (isDuplicate(error)) throw new GoogleAccountConflict();
  throw error;
}

// The Google subject, never its email address, controls access to a linked account.
export async function googleLoginAccount(db: Database, identity: GoogleClaims) {
  if (isOperatorEmail(identity.email)) throw new GoogleAccountConflict();
  try {
    return await db.transaction(async (tx) => {
      const { GoogleIdentity, User } = tx.orm.public;
      const existing = await GoogleIdentity.where({ subject: identity.subject })
        .select("userId")
        .first();
      if (existing?.userId === OPERATOR_ID) throw new GoogleAccountConflict();
      if (existing) return existing.userId;
      const user = await User.select("id").create({ email: identity.email });
      await GoogleIdentity.create({ subject: identity.subject, userId: user.id });
      // A verified provider email is not an application-owned verification event.
      return user.id;
    });
  } catch (error) {
    return translateConflict(error);
  }
}

export async function linkGoogleAccount(
  db: Database,
  sessionId: string,
  userId: string,
  subject: string,
) {
  if (userId === OPERATOR_ID) throw new GoogleAccountConflict();
  try {
    return await db.transaction(async (tx) => {
      const { GoogleIdentity, Session } = tx.orm.public;
      const session = await Session.where({ id: sessionId, userId })
        .where((row) => row.expiresAt.gt(new Date()))
        .select("id")
        .forUpdate()
        .first();
      if (!session) throw new GoogleAccountConflict();
      const attached = await GoogleIdentity.where({ subject }).select("userId").first();
      if (attached?.userId === userId) return;
      if (attached) throw new GoogleAccountConflict();
      await GoogleIdentity.create({ subject, userId });
    });
  } catch (error) {
    return translateConflict(error);
  }
}

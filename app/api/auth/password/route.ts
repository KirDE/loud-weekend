import bcrypt from "bcryptjs";
import { z } from "zod";
import { changeSignInMethods, refuseOldSession, signOutOthers } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { newPassword, refuseLongPassword } from "@/lib/new-password";
import { hashInTurn, reservePasswordChange, tooManyAttempts } from "@/lib/password-attempts";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ password: newPassword, pushEndpoint: z.string().optional() });

/** Sets the password of the account, or its first one, and signs out all other devices. */
export async function PUT(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("A password of at least 12 characters is required.");
  const { password, pushEndpoint } = parsed.data;
  const refused = refuseLongPassword(password) ?? refuseOldSession(session);
  if (refused) return refused;
  const { retryAfter } = reservePasswordChange(session.userId);
  if (retryAfter) return tooManyAttempts(retryAfter);
  const passwordHash = await hashInTurn(request.headers, () => bcrypt.hash(password, 12));
  if (!passwordHash) return tooManyAttempts();
  return changeSignInMethods(session, (transaction) =>
    transaction.orm.public.User.where({ id: session.userId }).updateFirst({
      passwordHash,
      ...signOutOthers(session.id, pushEndpoint),
    }),
  );
}

import { changeSignInMethods } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

/** Removes the Google link, also while Google sign-in is off. */
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  return changeSignInMethods(session, (transaction) =>
    transaction.orm.public.GoogleIdentity.where({ userId: session.userId }).deleteAndCount(),
  );
}

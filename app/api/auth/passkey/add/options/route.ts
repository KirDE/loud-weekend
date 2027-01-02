import { refuseOldSession } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { database } from "@/lib/database";
import { passkeyRegistrationOptions, setPasskeyCeremony } from "@/lib/passkeys";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const refused = refuseOldSession(session);
  if (refused) return refused;
  try {
    const options = await passkeyRegistrationOptions(
      session.user.email,
      await database.orm.public.Passkey.where({ userId: session.userId }).all(),
    );
    await setPasskeyCeremony({
      kind: "addition",
      challenge: options.challenge,
      sessionId: session.id,
      userId: options.user.id,
    });
    return Response.json({ options });
  } catch {
    return error("Passkey registration is unavailable.", 503);
  }
}

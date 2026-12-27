import { Prisma } from "@prisma/client";
import { changeSignInMethods } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { consumePasskeyCeremony, registrationResponse, verifyNewPasskey } from "@/lib/passkeys";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const parsed = registrationResponse.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid passkey response.");
  const ceremony = await consumePasskeyCeremony("addition");
  if (ceremony?.sessionId !== session.id)
    return error("Passkey registration expired. Please try again.");
  try {
    const passkey = await verifyNewPasskey(parsed.data, ceremony);
    if (!passkey) return error("Passkey registration could not be verified.");
    return await changeSignInMethods(session, (transaction) =>
      transaction.passkey.create({ data: { ...passkey, userId: session.userId } }),
    );
  } catch (reason) {
    if (reason instanceof Prisma.PrismaClientKnownRequestError && reason.code === "P2002")
      return error("This email or passkey is already registered.", 409);
    return error("Passkey registration could not be verified.");
  }
}

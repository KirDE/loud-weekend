import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { isOperatorEmail } from "@/lib/admin-operator-identity";
import { error } from "@/lib/api";
import { passkeyRegistrationOptions, setPasskeyCeremony } from "@/lib/passkeys";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ email: z.email() });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("A valid email is required.");
  const email = parsed.data.email.trim().toLowerCase();
  if (
    isOperatorEmail(email) ||
    (await db.user.findUnique({ where: { email }, select: { id: true } }))
  ) {
    return error("This email is already registered.", 409);
  }

  try {
    const options = await passkeyRegistrationOptions(email);
    await setPasskeyCeremony({
      kind: "registration",
      challenge: options.challenge,
      email,
      userId: options.user.id,
    });
    return Response.json({ options });
  } catch {
    return error("Passkey registration is unavailable.", 503);
  }
}

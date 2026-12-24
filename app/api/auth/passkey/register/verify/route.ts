import { Prisma } from "@prisma/client";
import { readSmallJson } from "@/lib/bounded-json";
import { createSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { isOperatorEmail } from "@/lib/admin-operator-identity";
import { error } from "@/lib/api";
import { consumePasskeyCeremony, registrationResponse, verifyNewPasskey } from "@/lib/passkeys";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = registrationResponse.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid passkey response.");
  const ceremony = await consumePasskeyCeremony("registration");
  if (!ceremony) return error("Passkey registration expired. Please try again.", 400);
  if (isOperatorEmail(ceremony.email)) return error("This email is already registered.", 409);

  try {
    const passkey = await verifyNewPasskey(parsed.data, ceremony);
    if (!passkey) return error("Passkey registration could not be verified.", 400);

    const user = await db.$transaction(async (transaction) => {
      const created = await transaction.user.create({
        data: { email: ceremony.email, passwordHash: null },
      });
      await transaction.passkey.create({ data: { ...passkey, userId: created.id } });
      return created;
    });
    await createSession(user.id);
    return Response.json(
      { user: { id: user.id, email: user.email, emailVerified: false } },
      { status: 201 },
    );
  } catch (reason) {
    if (reason instanceof Prisma.PrismaClientKnownRequestError && reason.code === "P2002") {
      return error("This email or passkey is already registered.", 409);
    }
    return error("Passkey registration could not be verified.", 400);
  }
}

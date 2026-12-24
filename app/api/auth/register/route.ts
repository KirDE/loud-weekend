import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { createSession } from "@/lib/auth";
import { error } from "@/lib/api";
import { isOperatorEmail } from "@/lib/admin-operator-identity";
import { newPassword, refuseLongPassword } from "@/lib/new-password";
import { hashInTurn, reserveRegistration, tooManyAttempts } from "@/lib/password-attempts";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ email: z.email(), password: newPassword });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success)
    return error("A valid email and a password of at least 12 characters are required.");
  const tooLong = refuseLongPassword(parsed.data.password);
  if (tooLong) return tooLong;
  const { retryAfter } = reserveRegistration(request.headers);
  if (retryAfter) return tooManyAttempts(retryAfter);
  const email = parsed.data.email.trim().toLowerCase();
  const alreadyRegistered = () => error("This email is already registered.", 409);
  if (isOperatorEmail(email) || (await db.user.findUnique({ where: { email } })))
    return alreadyRegistered();
  const passwordHash = await hashInTurn(request.headers, () =>
    bcrypt.hash(parsed.data.password, 12),
  );
  if (!passwordHash) return tooManyAttempts();
  let user;
  try {
    user = await db.user.create({ data: { email, passwordHash } });
  } catch (cause) {
    // A parallel request can take the address after the lookup above.
    if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === "P2002")
      return alreadyRegistered();
    throw cause;
  }
  await createSession(user.id);
  return Response.json(
    { user: { id: user.id, email: user.email, emailVerified: false } },
    { status: 201 },
  );
}

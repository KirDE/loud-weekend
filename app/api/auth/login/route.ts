import bcrypt from "bcryptjs";
import { z } from "zod";
import { readSmallJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
import { createSession } from "@/lib/auth";
import { error } from "@/lib/api";
import { hashInTurn, reserveLogin, tooManyAttempts } from "@/lib/password-attempts";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ email: z.email(), password: z.string().min(1).max(128) });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid credentials.", 401);
  const { email: address, password } = parsed.data;
  const email = address.trim().toLowerCase();
  const attempt = reserveLogin(request.headers, email);
  if (attempt.retryAfter) return tooManyAttempts(attempt.retryAfter);
  let failed = false;
  try {
    const user = await database.orm.public.User.where({ email }).first();
    const passwordHash = user?.passwordHash;
    const matches = passwordHash
      ? await hashInTurn(request.headers, () => bcrypt.compare(password, passwordHash))
      : false;
    if (!user || matches === false) {
      failed = true;
      return error("Invalid credentials.", 401);
    }
    if (matches === null) return tooManyAttempts();
    await createSession(user.id);
    return Response.json({ user: { id: user.id, email: user.email } });
  } finally {
    if (!failed) attempt.refund();
  }
}

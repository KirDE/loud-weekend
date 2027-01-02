import { z } from "zod";
import { database } from "@/lib/database";
import { error } from "@/lib/api";
import { readSmallJson } from "@/lib/bounded-json";
import { verificationTokenHash } from "@/lib/email-verification";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ token: z.string().min(20).max(200) });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid verification token.");
  const verified = await database.transaction(async (tx) => {
    const { EmailVerificationToken, User } = tx.orm.public;
    const [consumed] = await EmailVerificationToken.where({
      tokenHash: verificationTokenHash(parsed.data.token),
    })
      .where((row) => row.expiresAt.gt(new Date()))
      .deleteAll();
    if (!consumed) return false;
    await User.where({ id: consumed.userId }).updateFirst({ emailVerifiedAt: new Date() });
    await EmailVerificationToken.where({ userId: consumed.userId }).deleteAndCount();
    return true;
  });
  if (!verified) return error("Verification token is invalid or expired.", 410);
  return Response.json({ verified: true });
}

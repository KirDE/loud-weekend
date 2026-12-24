import { z } from "zod";
import { db } from "@/lib/db";
import { error } from "@/lib/api";
import { readSmallJson } from "@/lib/bounded-json";
import { verificationTokenHash } from "@/lib/email-verification";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { Prisma } from "@prisma/client";

const input = z.object({ token: z.string().min(20).max(200) });

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("Invalid verification token.");
  const verified = await db.$transaction(async (tx) => {
    const [consumed] = await tx.$queryRaw<Array<{ userId: string }>>(Prisma.sql`
      DELETE FROM "EmailVerificationToken"
      WHERE "tokenHash" = ${verificationTokenHash(parsed.data.token)}
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      RETURNING "userId"
    `);
    if (!consumed) return false;
    await tx.user.update({ where: { id: consumed.userId }, data: { emailVerifiedAt: new Date() } });
    await tx.emailVerificationToken.deleteMany({ where: { userId: consumed.userId } });
    return true;
  });
  if (!verified) return error("Verification token is invalid or expired.", 410);
  return Response.json({ verified: true });
}

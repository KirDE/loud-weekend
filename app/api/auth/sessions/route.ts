import { z } from "zod";
import { signOutOthers } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { db } from "@/lib/db";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { lockSession } from "@/lib/session-lock";

const input = z.object({ pushEndpoint: z.string().optional() });

/** Signs out every other device. The session of this request stays. */
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const { data } = input.safeParse(await readSmallJson(request));
  return db.$transaction(async (transaction) => {
    if (!(await lockSession(transaction, session))) return error("Authentication required.", 401);
    await transaction.user.update({
      where: { id: session.userId },
      data: signOutOthers(session.id, data?.pushEndpoint),
    });
    return new Response(null, { status: 204 });
  });
}

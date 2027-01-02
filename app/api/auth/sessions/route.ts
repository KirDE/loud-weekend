import { z } from "zod";
import { signOutOthers } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { database } from "@/lib/database";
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
  return database.transaction(async (transaction) => {
    if (!(await lockSession(transaction, session))) return error("Authentication required.", 401);
    await transaction.orm.public.User.where({ id: session.userId }).updateFirst(
      signOutOthers(session.id, data?.pushEndpoint),
    );
    return new Response(null, { status: 204 });
  });
}

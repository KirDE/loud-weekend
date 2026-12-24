import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { db } from "@/lib/db";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

/** Signs out every other device. The session of this request stays. */
export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  await db.session.deleteMany({ where: { userId: session.userId, id: { not: session.id } } });
  return new Response(null, { status: 204 });
}

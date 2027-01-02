import { z } from "zod";
import { changeSignInMethods } from "@/lib/account-security";
import { error } from "@/lib/api";
import { currentSession } from "@/lib/auth";
import { readSmallJson } from "@/lib/bounded-json";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

const input = z.object({ id: z.string().min(1).max(2048) });

export async function DELETE(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const session = await currentSession();
  if (!session) return error("Authentication required.", 401);
  const parsed = input.safeParse(await readSmallJson(request));
  if (!parsed.success) return error("A passkey is required.");
  return changeSignInMethods(session, (transaction) =>
    transaction.orm.public.Passkey.where({
      id: parsed.data.id,
      userId: session.userId,
    }).deleteAndCount(),
  );
}

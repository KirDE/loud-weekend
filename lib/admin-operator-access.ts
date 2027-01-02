import { cookies } from "next/headers";
import { database } from "@/lib/database";
import {
  isOperatorIdentity,
  OPERATOR_COOKIE,
  OPERATOR_SESSION_MS,
  operatorTokenHash,
} from "@/lib/admin-operator-identity";

export async function currentOperatorAdmin() {
  const token = (await cookies()).get(OPERATOR_COOKIE)?.value;
  if (!token || !/^[\w-]{43}$/.test(token)) return null;
  const session = await database.orm.public.Session.where({ tokenHash: operatorTokenHash(token) })
    .include("user")
    .first();
  if (!session || session.expiresAt <= new Date()) return null;
  if (session.expiresAt.getTime() - session.createdAt.getTime() > OPERATOR_SESSION_MS) return null;
  const { user } = session;
  if (!isOperatorIdentity(user) || user.role !== "ADMIN") return null;
  return { id: user.id, email: user.email, role: user.role, emailVerified: false };
}

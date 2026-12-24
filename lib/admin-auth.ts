import type { UserRole } from "@prisma/client";
import { currentUser } from "@/lib/auth";
import { currentAdmin } from "@/lib/admin-access";
import { currentOperatorAdmin } from "@/lib/admin-operator-access";
import { ADMIN_ROLES, roleAllowed } from "@/lib/admin-policy";
import { error } from "@/lib/api";
export { rejectUntrustedOrigin, requestHasTrustedOrigin } from "@/lib/request-origin";
export { ADMIN_ROLES, roleAllowed };

export type AdminActor = { id: string; email: string; role: UserRole };

export async function requireAdminActor(
  allowed: readonly UserRole[] = ADMIN_ROLES,
): Promise<{ response: Response; actor: null } | { response: null; actor: AdminActor }> {
  const actor = await currentAdmin(allowed);
  if (actor) return { response: null, actor };
  const signedIn = (await currentUser()) ?? (await currentOperatorAdmin());
  return signedIn
    ? { response: error("Administrator access required.", 403), actor: null }
    : { response: error("Authentication required.", 401), actor: null };
}

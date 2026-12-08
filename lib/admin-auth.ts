import type { UserRole } from "@prisma/client";
import { currentUser } from "@/lib/auth";
import { currentOperatorAdmin } from "@/lib/admin-operator-access";
import { ADMIN_ROLES, roleAllowed } from "@/lib/admin-policy";
import { error } from "@/lib/api";
export { rejectUntrustedOrigin, requestHasTrustedOrigin } from "@/lib/request-origin";
export { ADMIN_ROLES, roleAllowed };

export type AdminActor = { id: string; email: string; role: UserRole };

export function accessStatus(role: UserRole | null, allowed: readonly UserRole[] = ADMIN_ROLES) {
  if (!role) return 401;
  return roleAllowed(role, allowed) ? 200 : 403;
}

export async function requireAdminActor(
  allowed: readonly UserRole[] = ADMIN_ROLES,
): Promise<{ response: Response; actor: null } | { response: null; actor: AdminActor }> {
  const actor = (await currentUser()) ?? (await currentOperatorAdmin());
  const status = accessStatus(actor?.role ?? null, allowed);
  if (status === 401) return { response: error("Authentication required.", 401), actor: null };
  if (status === 403) return { response: error("Administrator role required.", 403), actor: null };
  return { response: null, actor: actor as AdminActor };
}

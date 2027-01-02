import { currentUser } from "@/lib/auth";
import { currentOperatorAdmin } from "@/lib/admin-operator-access";
import { ADMIN_ROLES, adminEmailAllowed, roleAllowed, type UserRole } from "@/lib/admin-policy";

export async function currentAdmin(allowedRoles: readonly UserRole[] = ADMIN_ROLES) {
  const user = await currentUser();
  if (!user) {
    const operator = await currentOperatorAdmin();
    return operator && roleAllowed(operator.role, allowedRoles) ? operator : null;
  }
  if (!roleAllowed(user.role, allowedRoles)) return null;
  return adminEmailAllowed(user.email) ? user : null;
}

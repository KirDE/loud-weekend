import type { EnumValue } from "./database.ts";
import { isOperatorIdentity, OPERATOR_ID } from "./admin-operator-identity.ts";

export type UserRole = EnumValue<"UserRole">;
export const ADMIN_ROLES: readonly UserRole[] = ["EDITOR", "ADMIN"];

export function roleAllowed(role: UserRole, allowed: readonly UserRole[] = ADMIN_ROLES) {
  return allowed.includes(role);
}

export function adminEmailAllowed(email: string) {
  const allowed = (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email.toLowerCase());
}

type Reviewer = Parameters<typeof isOperatorIdentity>[0] & { role: UserRole };

export function proposalReviewerAllowed(actor: Reviewer | null): actor is Reviewer {
  if (!actor || !roleAllowed(actor.role)) return false;
  return actor.id === OPERATOR_ID
    ? actor.role === "ADMIN" && isOperatorIdentity(actor)
    : adminEmailAllowed(actor.email);
}

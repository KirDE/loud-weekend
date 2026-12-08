import { sessionTokenHash } from "./session-token.ts";

export const OPERATOR_ID = "loud-weekend-automation";
export const OPERATOR_EMAIL = "automation@loud-weekend.invalid";
export const OPERATOR_COOKIE = "festival_radar_operator";
export const OPERATOR_SESSION_MS = 60_000;

export function isOperatorEmail(email: string) {
  return email.toLowerCase() === OPERATOR_EMAIL;
}

export function isOperatorIdentity(user: {
  id: string;
  email: string;
  passwordHash: string | null;
  emailVerifiedAt: Date | null;
}) {
  return (
    user.id === OPERATOR_ID &&
    user.email === OPERATOR_EMAIL &&
    user.passwordHash === null &&
    user.emailVerifiedAt === null
  );
}

export function operatorTokenHash(token: string) {
  const release = process.env.DEPLOYED_COMMIT ?? "development";
  return sessionTokenHash(`loud-weekend-operator\0${release}\0${token}`);
}

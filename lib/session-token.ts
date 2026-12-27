import { createHash, randomBytes } from "node:crypto";

export const SESSION_COOKIE = "festival_radar_session";

/** Account deletion and changes of the sign-in methods need a session that started after this. */
export const recentSignInCutoff = () => new Date(Date.now() - 10 * 60 * 1000);

export function newSessionToken() {
  return randomBytes(32).toString("base64url");
}

export function sessionTokenHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

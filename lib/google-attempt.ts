import { createHash, randomBytes } from "node:crypto";
import { param } from "@prisma/orm-postgres/runtime";
import type { Database } from "./database";
import { decrypt, encrypt } from "./secrets";
import { newGoogleOAuthChallenge } from "./google-authorization";

export const googleAttemptLifetime = 5 * 60 * 1000;
const opaqueToken = /^[A-Za-z0-9_-]{43}$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export async function beginGoogleAttempt(db: Database, sessionId: string | null) {
  const challenge = newGoogleOAuthChallenge();
  const browserToken = randomBytes(32).toString("base64url");
  // A plain subquery can run again for every row, and then the limit does not hold.
  const expired = db.raw.sql`
    WITH expired AS MATERIALIZED (
      SELECT "stateHash" FROM "GoogleOAuthAttempt"
      WHERE "expiresAt" <= (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "GoogleOAuthAttempt" WHERE "stateHash" IN (SELECT "stateHash" FROM expired)
  `;
  await db.execute(expired.affectedCount().build());
  await db.orm.public.GoogleOAuthAttempt.create({
    stateHash: hash(challenge.state),
    browserHash: hash(browserToken),
    nonce: challenge.nonce,
    encryptedVerifier: encrypt(challenge.verifier),
    sessionId,
    expiresAt: new Date(Date.now() + googleAttemptLifetime),
  });
  return { challenge, browserToken };
}

export async function consumeGoogleAttempt(
  db: Database,
  state: string,
  browserToken: string,
  sessionId: string | null,
) {
  if (!opaqueToken.test(state) || !opaqueToken.test(browserToken)) return null;
  // DELETE RETURNING binds and consumes the challenge as one operation. The
  // link flow records the exact session, not just a user ID or email.
  const consumed = db.raw.sql`
    DELETE FROM "GoogleOAuthAttempt"
    WHERE "stateHash" = ${hash(state)} AND "browserHash" = ${hash(browserToken)}
      AND "sessionId" IS NOT DISTINCT FROM ${param(sessionId, { codecId: "pg/text@1" })}::text
      AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      AND ("sessionId" IS NULL OR EXISTS (
        SELECT 1 FROM "Session" WHERE "id" = "GoogleOAuthAttempt"."sessionId"
          AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      ))
    RETURNING "nonce", "encryptedVerifier"
  `.returnsRow({ nonce: "pg/text@1", encryptedVerifier: "pg/text@1" });
  const [attempt] = await db.query(consumed.build());
  if (!attempt) return null;
  try {
    const verifier = decrypt(attempt.encryptedVerifier);
    return opaqueToken.test(verifier) ? { nonce: attempt.nonce, verifier } : null;
  } catch {
    return null;
  }
}

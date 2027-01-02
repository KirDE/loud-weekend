import { createHash, randomBytes } from "node:crypto";
import { database } from "./database.ts";
import { sendEmail } from "./email-webhook.ts";
import { emailConfirmationCopy } from "./email-confirmation-copy.ts";
import type { Language } from "./language-preference.ts";

const tokenLifetimeMs = 30 * 60 * 1000;
const resendDelayMs = 60 * 1000;

export const verificationTokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export async function createEmailVerification(user: { id: string; email: string }) {
  const tokens = database.orm.public.EmailVerificationToken;
  const recent = await tokens
    .where({ userId: user.id })
    .orderBy((row) => row.createdAt.desc())
    .first();
  if (recent && Date.now() - recent.createdAt.getTime() < resendDelayMs)
    return { status: "rate_limited" as const };
  const token = randomBytes(32).toString("base64url");
  // An earlier mail may arrive late. Its link must work until it expires.
  await tokens
    .where({ userId: user.id })
    .where((row) => row.expiresAt.lte(new Date()))
    .deleteAndCount();
  const record = await tokens.create({
    userId: user.id,
    tokenHash: verificationTokenHash(token),
    expiresAt: new Date(Date.now() + tokenLifetimeMs),
  });
  return { status: "created" as const, token, record };
}

export async function sendEmailVerification(
  user: { email: string },
  token: string,
  idempotencyKey: string,
  language: Language,
) {
  const appUrl = process.env.APP_URL;
  if (!appUrl) throw new Error("Email verification needs the address of the app");
  const confirmation = new URL("/notifications/confirm-email/", appUrl);
  // Browsers do not send the fragment, so the token stays out of access logs.
  confirmation.hash = `token=${token}`;
  const { mailSubject, mailText } = emailConfirmationCopy[language];
  await sendEmail(
    {
      kind: "email-verification",
      to: user.email,
      subject: mailSubject,
      text: `${mailText} ${confirmation}`,
    },
    idempotencyKey,
  );
}

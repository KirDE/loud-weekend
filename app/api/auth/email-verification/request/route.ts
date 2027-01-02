import { error, requireUser } from "@/lib/api";
import { webhookUrl } from "@/lib/notification-providers";
import { createEmailVerification, sendEmailVerification } from "@/lib/email-verification";
import { requestLanguage } from "@/lib/request-language";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const sessionUser = await requireUser();
  if (!sessionUser) return error("Authentication required.", 401);
  if (sessionUser.emailVerified) return Response.json({ verified: true });
  if (!webhookUrl(process.env.EMAIL_WEBHOOK_URL) || !process.env.APP_URL)
    return error("Email verification is unavailable.", 503);
  const created = await createEmailVerification(sessionUser);
  if (created.status === "rate_limited")
    return error("A verification email was requested recently. Try again later.", 429);
  try {
    await sendEmailVerification(
      sessionUser,
      created.token,
      created.record.id,
      await requestLanguage(),
    );
  } catch {
    // The relay may still send this mail, so its link stays valid until it expires.
    return error(
      "The mail service did not confirm sending. The email may still arrive; if not, try again in a minute.",
      502,
    );
  }
  return Response.json({ sent: true }, { status: 202 });
}

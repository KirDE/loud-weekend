import { error, requireUser } from "@/lib/api";
import { telegramBot } from "@/lib/notification-providers";
import { rejectUntrustedOrigin } from "@/lib/request-origin";
import { issueTelegramCode } from "@/lib/telegram-chat";

/** Creates the one-time link that connects a Telegram chat to the signed-in account. */
export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const user = await requireUser();
  if (!user) return error("Authentication required.", 401);
  const bot = telegramBot();
  if (!bot) return error("Telegram is unavailable.", 503);
  const url = `https://t.me/${bot.name}?start=${await issueTelegramCode(user.id)}`;
  return Response.json({ url }, { status: 201 });
}

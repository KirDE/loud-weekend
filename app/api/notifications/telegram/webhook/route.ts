import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { error } from "@/lib/api";
import { readSmallJson } from "@/lib/bounded-json";
import { telegramBot } from "@/lib/notification-providers";
import { answerTelegramMessage } from "@/lib/telegram-chat";

const update = z.object({
  message: z.object({
    chat: z.object({ id: z.number().int(), type: z.string() }),
    from: z.object({ language_code: z.string().optional() }).optional(),
    text: z.string().optional(),
  }),
});
const digest = (value: string) => createHash("sha256").update(value).digest();

/** Receives messages to the bot. Telegram sends the agreed secret with each of them. */
export async function POST(request: Request) {
  const bot = telegramBot();
  const secret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!bot || !timingSafeEqual(digest(secret), digest(bot.webhookSecret)))
    return error("Unauthorized.", 401);
  const parsed = update.safeParse(await readSmallJson(request));
  // Telegram repeats an update until it is accepted, so other kinds of updates are accepted too.
  if (!parsed.success) return Response.json({});
  const { message } = parsed.data;
  const text = await answerTelegramMessage(message);
  // Telegram carries out a method that the answer to a webhook request names.
  return Response.json(text ? { method: "sendMessage", chat_id: message.chat.id, text } : {});
}

import { createHash, randomBytes } from "node:crypto";
import { NotificationChannel } from "@prisma/client";
import { db } from "./db.ts";
import { isLanguage } from "./language-preference.ts";

/** The settings page and the guide name this lifetime. */
const codeLifetimeMs = 10 * 60 * 1000;
const codeDigest = (code: string) => createHash("sha256").update(code).digest("hex");

const replies = {
  en: {
    connected:
      "This chat is connected. The alerts you chose in the notification settings arrive here. " +
      "Send /stop to end them.",
    refused:
      "This link has expired or was already used. Create a new one in the notification settings:",
    stopped: "This chat is no longer connected and gets no more alerts.",
    help:
      "Send /stop to end the alerts. " +
      "To connect this chat, create a link in the notification settings:",
  },
  de: {
    connected:
      "Dieser Chat ist verbunden. Hier kommen die Meldungen an, die du in den " +
      "Benachrichtigungseinstellungen gewählt hast. Mit /stop beendest du sie.",
    refused:
      "Dieser Link ist abgelaufen oder wurde schon verwendet. " +
      "Erstelle einen neuen in den Benachrichtigungseinstellungen:",
    stopped: "Dieser Chat ist nicht mehr verbunden und erhält keine Meldungen mehr.",
    help:
      "Mit /stop beendest du die Meldungen. " +
      "Um diesen Chat zu verbinden, erstelle einen Link in den Benachrichtigungseinstellungen:",
  },
  ru: {
    connected:
      "Чат подключён. Сюда будут приходить уведомления, выбранные в настройках. " +
      "Чтобы отключить их, отправьте /stop.",
    refused:
      "Ссылка устарела или уже использована. Создайте новую на странице настроек уведомлений:",
    stopped: "Чат отключён. Уведомления сюда больше не придут.",
    help:
      "Чтобы отключить уведомления, отправьте /stop. " +
      "Чтобы подключить чат, создайте ссылку на странице настроек уведомлений:",
  },
};

type TelegramMessage = {
  chat: { id: number; type: string };
  from?: { language_code?: string };
  text?: string;
};

/** Returns the one-time code for the bot link. It replaces an earlier code of this account. */
export async function issueTelegramCode(userId: string) {
  const code = randomBytes(32).toString("base64url");
  const data = {
    codeDigest: codeDigest(code),
    expiresAt: new Date(Date.now() + codeLifetimeMs),
  };
  await db.telegramConnectCode.upsert({
    where: { userId },
    create: { userId, ...data },
    update: data,
  });
  return code;
}

/** Uses up the code and makes this chat the only Telegram chat of its account. */
async function connectChat(code: string, endpoint: string) {
  return db.$transaction(async (tx) => {
    const [used] = await tx.$queryRaw<{ userId: string }[]>`
      DELETE FROM "TelegramConnectCode"
      WHERE "codeDigest" = ${codeDigest(code)}
        AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      RETURNING "userId"
    `;
    if (!used) return false;
    const telegram = { userId: used.userId, channel: NotificationChannel.TELEGRAM };
    await tx.notificationSubscription.deleteMany({ where: telegram });
    await tx.notificationSubscription.create({
      data: { ...telegram, endpoint, confirmedAt: new Date() },
    });
    return true;
  });
}

/** Handles one message to the bot and returns the answer for its chat, or null for no answer. */
export async function answerTelegramMessage({ chat, from, text = "" }: TelegramMessage) {
  // Everybody in a group could read the code and receive the alerts of the account.
  if (chat.type !== "private") return null;
  const language = from?.language_code?.slice(0, 2);
  const reply = replies[isLanguage(language) ? language : "en"];
  const endpoint = String(chat.id);
  const [command, code] = text.trim().split(/\s+/);
  if (command === "/stop") {
    await db.notificationSubscription.deleteMany({
      where: { channel: NotificationChannel.TELEGRAM, endpoint },
    });
    return reply.stopped;
  }
  const settings = new URL("/notifications/", process.env.APP_URL);
  if (command !== "/start" || !code) return `${reply.help} ${settings}`;
  return (await connectChat(code, endpoint)) ? reply.connected : `${reply.refused} ${settings}`;
}

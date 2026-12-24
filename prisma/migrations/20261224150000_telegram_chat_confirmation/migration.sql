-- Existing Telegram rows keep NULL here and stay unused until their chat confirms them.
ALTER TABLE "NotificationSubscription" ADD COLUMN "confirmedAt" TIMESTAMP(3);

CREATE TABLE "TelegramConnectCode" (
  "userId" TEXT NOT NULL,
  "codeDigest" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TelegramConnectCode_pkey" PRIMARY KEY ("userId"),
  CONSTRAINT "TelegramConnectCode_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "TelegramConnectCode_codeDigest_key" ON "TelegramConnectCode"("codeDigest");

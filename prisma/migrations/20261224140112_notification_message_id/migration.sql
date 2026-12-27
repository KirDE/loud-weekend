-- The deliveries of one message share this ID from its first attempt on. Older rows keep NULL.
ALTER TABLE "NotificationDelivery" ADD COLUMN "messageId" TEXT;

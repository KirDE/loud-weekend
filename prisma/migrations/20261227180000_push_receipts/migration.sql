-- AlterTable
ALTER TABLE "NotificationDelivery" ADD COLUMN "deliveredTo" TEXT[] DEFAULT ARRAY[]::TEXT[];

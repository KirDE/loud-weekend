-- No backfill: an artist without a stored check is checked first.
ALTER TABLE "Artist" ADD COLUMN "enrichmentCheckedAt" TIMESTAMP(3);
ALTER TABLE "Artist" ADD COLUMN "enrichmentReason" TEXT;

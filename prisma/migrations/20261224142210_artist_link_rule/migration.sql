-- No backfill: existing decisions are not automatic, and unchecked artists come first.
ALTER TABLE "Artist" ADD COLUMN "linksCheckedAt" TIMESTAMP(3);
ALTER TABLE "ArtistLink" ADD COLUMN "automatic" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ArtistLink" ADD COLUMN "withdrawnReason" TEXT;

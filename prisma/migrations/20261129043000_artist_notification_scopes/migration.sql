-- Separate scopes keep old binaries from reading artist watches as global festival preferences.
CREATE TABLE "ArtistWatch" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "artistId" TEXT NOT NULL,
  "channel" "NotificationChannel" NOT NULL,
  "frequency" "NotificationFrequency" NOT NULL DEFAULT 'IMMEDIATE',
  "enabled" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ArtistWatch_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ArtistWatch_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ArtistWatch_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ArtistWatch_userId_artistId_channel_key" ON "ArtistWatch"("userId", "artistId", "channel");
CREATE INDEX "ArtistWatch_artistId_enabled_idx" ON "ArtistWatch"("artistId", "enabled");
ALTER TABLE "NotificationEvent" ADD COLUMN "artistId" TEXT;
ALTER TABLE "NotificationEvent" ADD CONSTRAINT "NotificationEvent_artist_scope_check"
  CHECK ("artistId" IS NULL OR "type" = 'ARTIST_ADDED');

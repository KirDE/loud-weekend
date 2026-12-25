CREATE TABLE "ArtistRepertoire" (
    "artistId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "songs" JSONB NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ArtistRepertoire_pkey" PRIMARY KEY ("artistId", "provider"),
    CONSTRAINT "ArtistRepertoire_provider_check" CHECK ("provider" IN ('spotify', 'youtube_music')),
    CONSTRAINT "ArtistRepertoire_artistId_fkey"
      FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

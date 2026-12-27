ALTER TABLE "Artist" ADD COLUMN "mediaCheckedAt" TIMESTAMP(3), ADD COLUMN "mediaWithheldReason" TEXT;

CREATE TABLE "ArtistPicture" (
  "artistId" TEXT NOT NULL,
  "assetHash" CHAR(64) NOT NULL,
  "width" INTEGER NOT NULL,
  "height" INTEGER NOT NULL,
  "author" TEXT,
  "license" TEXT NOT NULL,
  "licenseUrl" TEXT,
  "sourceUrl" TEXT NOT NULL,
  "fileSha1" TEXT NOT NULL,
  CONSTRAINT "ArtistPicture_pkey" PRIMARY KEY ("artistId"),
  CONSTRAINT "ArtistPicture_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id")
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ArtistPicture_assetHash_fkey" FOREIGN KEY ("assetHash") REFERENCES "AssetBlob"("sha256")
    ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ArtistPicture_assetHash_idx" ON "ArtistPicture"("assetHash");

CREATE TABLE "ArtistText" (
  "artistId" TEXT NOT NULL,
  "language" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "revisionId" BIGINT NOT NULL,
  CONSTRAINT "ArtistText_pkey" PRIMARY KEY ("artistId", "language"),
  CONSTRAINT "ArtistText_language_check" CHECK ("language" IN ('en', 'de', 'ru')),
  CONSTRAINT "ArtistText_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id")
    ON DELETE CASCADE ON UPDATE CASCADE
);

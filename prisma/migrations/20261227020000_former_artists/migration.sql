-- One row for each artist record that an operator joined into another one.
CREATE TABLE "FormerArtist" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "artistId" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FormerArtist_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "FormerArtist_slug_key" ON "FormerArtist"("slug");
CREATE INDEX "FormerArtist_artistId_idx" ON "FormerArtist"("artistId");
ALTER TABLE "FormerArtist" ADD CONSTRAINT "FormerArtist_artistId_fkey"
    FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE CASCADE ON UPDATE CASCADE;

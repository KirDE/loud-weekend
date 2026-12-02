CREATE TABLE "EditionOrganizer" (
    "editionId" TEXT PRIMARY KEY REFERENCES "FestivalEdition"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "publicationId" TEXT NOT NULL UNIQUE REFERENCES "CatalogPublication"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    "name" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL
);

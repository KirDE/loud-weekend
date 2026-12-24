-- The festival facts that an archived edition keeps when the festival later changes them.
CREATE TABLE "EditionArchivedFestival" (
    "editionId" TEXT PRIMARY KEY REFERENCES "FestivalEdition"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "name" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "city" TEXT,
    "officialUrl" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION
);

-- A trigger covers every way to archive an edition. An edition that is archived already keeps its row.
CREATE FUNCTION keep_archived_festival() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."recordState" = 'ARCHIVED' THEN
    INSERT INTO "EditionArchivedFestival"
      ("editionId", "name", "country", "countryCode", "city", "officialUrl", "latitude", "longitude")
    SELECT NEW."id", "name", "country", "countryCode", "city", "officialUrl", "latitude", "longitude"
    FROM "Festival" WHERE "id" = NEW."festivalId"
    ON CONFLICT ("editionId") DO NOTHING;
  ELSE
    DELETE FROM "EditionArchivedFestival" WHERE "editionId" = NEW."id";
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER "FestivalEdition_keep_archived_festival"
  AFTER INSERT OR UPDATE OF "recordState" ON "FestivalEdition"
  FOR EACH ROW EXECUTE FUNCTION keep_archived_festival();

-- Editions that are archived already keep what their public pages show today.
INSERT INTO "EditionArchivedFestival"
  ("editionId", "name", "country", "countryCode", "city", "officialUrl", "latitude", "longitude")
SELECT edition."id", festival."name", festival."country", festival."countryCode", festival."city",
  festival."officialUrl", festival."latitude", festival."longitude"
FROM "FestivalEdition" AS edition
JOIN "Festival" AS festival ON festival."id" = edition."festivalId"
WHERE edition."recordState" = 'ARCHIVED';

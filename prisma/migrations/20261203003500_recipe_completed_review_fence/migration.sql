ALTER TABLE "FestivalSource" ADD COLUMN "reviewPinId" TEXT;
CREATE UNIQUE INDEX "FestivalSource_reviewPinId_key" ON "FestivalSource"("reviewPinId");
ALTER TABLE "FestivalSource" ADD CONSTRAINT "FestivalSource_reviewPinId_fkey"
    FOREIGN KEY ("reviewPinId") REFERENCES "RecipeAttemptPin"(id)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "ImporterRecipeCaptureRun" ADD COLUMN "attemptPinId" TEXT;

CREATE UNIQUE INDEX "RecipeAttemptPin_id_sourceId_revision_key"
    ON "RecipeAttemptPin"("id", "sourceId", "revision");

CREATE UNIQUE INDEX "ImporterRecipeCaptureRun_attemptPinId_key" ON "ImporterRecipeCaptureRun"("attemptPinId");

ALTER TABLE "ImporterRecipeCaptureRun"
    ADD CONSTRAINT "ImporterRecipeCaptureRun_attemptPinId_sourceId_revision_fkey"
    FOREIGN KEY ("attemptPinId", "sourceId", "revision")
    REFERENCES "RecipeAttemptPin"("id", "sourceId", "revision")
    ON DELETE RESTRICT ON UPDATE CASCADE;

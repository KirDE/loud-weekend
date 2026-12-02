ALTER TABLE "IngestionAttempt" ADD COLUMN "recipeCaptureId" TEXT;

CREATE UNIQUE INDEX "IngestionAttempt_recipeCaptureId_key" ON "IngestionAttempt"("recipeCaptureId");

ALTER TABLE "IngestionAttempt"
    ADD CONSTRAINT "IngestionAttempt_recipeCaptureId_fkey"
    FOREIGN KEY ("recipeCaptureId") REFERENCES "ImporterRecipeCaptureRun"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

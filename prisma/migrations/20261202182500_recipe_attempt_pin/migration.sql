CREATE TABLE "RecipeAttemptPin" (
    "id" TEXT PRIMARY KEY,
    "sourceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "generation" INTEGER NOT NULL CHECK ("generation" > 0),
    "claimedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RecipeAttemptPin_sourceId_revision_fkey"
        FOREIGN KEY ("sourceId", "revision")
        REFERENCES "ImporterRecipeDraft"("sourceId", "revision") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "RecipeAttemptPin_sourceId_claimedAt_idx" ON "RecipeAttemptPin"("sourceId", "claimedAt");

CREATE TRIGGER "RecipeAttemptPin_immutable"
    BEFORE UPDATE OR DELETE ON "RecipeAttemptPin"
    FOR EACH ROW EXECUTE FUNCTION reject_importer_recipe_draft_change();

ALTER TABLE "FestivalSource" ADD COLUMN "leaseRecipeAttemptId" TEXT;
CREATE UNIQUE INDEX "FestivalSource_leaseRecipeAttemptId_key" ON "FestivalSource"("leaseRecipeAttemptId");

-- The scheduler claims the source and inserts its receipt in the same transaction.
ALTER TABLE "FestivalSource"
    ADD CONSTRAINT "FestivalSource_leaseRecipeAttemptId_fkey"
        FOREIGN KEY ("leaseRecipeAttemptId") REFERENCES "RecipeAttemptPin"("id")
        ON DELETE RESTRICT ON UPDATE RESTRICT DEFERRABLE INITIALLY DEFERRED,
    ADD CONSTRAINT "FestivalSource_lease_receipt_has_pin_check"
        CHECK ("leaseRecipeAttemptId" IS NULL OR "leaseRecipeRevision" IS NOT NULL);

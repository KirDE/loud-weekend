-- Existing pins predate this baseline and intentionally retain NULL.
ALTER TABLE "RecipeAttemptPin" ADD COLUMN "catalogueContext" JSONB;

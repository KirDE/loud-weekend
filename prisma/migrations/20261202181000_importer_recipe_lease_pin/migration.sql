ALTER TABLE "FestivalSource"
    ADD COLUMN "leaseRecipeRevision" INTEGER,
    ADD COLUMN "leaseRecipeGeneration" INTEGER,
    ADD CONSTRAINT "FestivalSource_lease_recipe_pin_check" CHECK (
        ("leaseRecipeRevision" IS NULL AND "leaseRecipeGeneration" IS NULL) OR
        ("leaseRecipeRevision" IS NOT NULL AND "leaseRecipeRevision" > 0 AND
         "leaseRecipeGeneration" IS NOT NULL AND "leaseRecipeGeneration" > 0 AND
         "leaseOwner" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL)
    );

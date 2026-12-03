-- Recipe rejection has one terminal, append-only receipt per candidate; other audit actions are unchanged.
CREATE UNIQUE INDEX "AdminAuditEntry_recipe_rejection_target_key"
    ON "AdminAuditEntry" ("target") WHERE "action" = 'ingestion.recipe.reject';

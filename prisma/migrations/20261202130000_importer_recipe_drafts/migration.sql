CREATE TABLE "ImporterRecipeDraft" (
    "sourceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL CHECK ("revision" > 0),
    "editionId" TEXT NOT NULL,
    "binding" JSONB NOT NULL,
    "recipe" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImporterRecipeDraft_pkey" PRIMARY KEY ("sourceId", "revision"),
    CONSTRAINT "ImporterRecipeDraft_sourceId_fkey" FOREIGN KEY ("sourceId")
        REFERENCES "FestivalSource"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE FUNCTION reject_importer_recipe_draft_change() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Importer recipe drafts are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ImporterRecipeDraft_immutable"
    BEFORE UPDATE OR DELETE ON "ImporterRecipeDraft"
    FOR EACH ROW EXECUTE FUNCTION reject_importer_recipe_draft_change();

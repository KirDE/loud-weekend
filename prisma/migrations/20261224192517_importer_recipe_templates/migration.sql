CREATE TABLE "ImporterRecipeTemplate" (
    "templateId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL CHECK ("revision" > 0),
    "definition" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ImporterRecipeTemplate_pkey" PRIMARY KEY ("templateId", "revision")
);

CREATE FUNCTION reject_importer_recipe_template_change() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Importer recipe templates are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ImporterRecipeTemplate_immutable"
    BEFORE UPDATE OR DELETE ON "ImporterRecipeTemplate"
    FOR EACH ROW EXECUTE FUNCTION reject_importer_recipe_template_change();

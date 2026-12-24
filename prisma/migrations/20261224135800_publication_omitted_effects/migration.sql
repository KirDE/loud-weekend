-- Earlier receipts keep NULL: they do not record why an effect was left out.
ALTER TABLE "CatalogPublication" ADD COLUMN "omittedEffects" JSONB;

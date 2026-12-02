CREATE TABLE "ImporterRecipeCaptureRun" (
    "id" TEXT PRIMARY KEY,
    "sourceId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "recordedBy" TEXT NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL CHECK ("expiresAt" > "recordedAt"),
    "manifest" JSONB NOT NULL CHECK (octet_length("manifest"::text) <= 32768),
    "manifestSha256" TEXT NOT NULL CHECK ("manifestSha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "ImporterRecipeCaptureRun_sourceId_revision_fkey" FOREIGN KEY ("sourceId", "revision")
        REFERENCES "ImporterRecipeDraft"("sourceId", "revision") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "ImporterRecipeCaptureRun_expiresAt_idx" ON "ImporterRecipeCaptureRun"("expiresAt");

CREATE FUNCTION reject_importer_recipe_capture_change() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'Importer recipe captures cannot be changed';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ImporterRecipeCaptureRun_immutable"
    BEFORE UPDATE OR DELETE ON "ImporterRecipeCaptureRun"
    FOR EACH ROW EXECUTE FUNCTION reject_importer_recipe_capture_change();

CREATE TABLE "ImporterRecipeCaptureBody" (
    "runId" TEXT NOT NULL,
    "position" INTEGER NOT NULL CHECK ("position" BETWEEN 0 AND 3),
    "body" BYTEA NOT NULL CHECK (octet_length("body") <= 524288),
    CONSTRAINT "ImporterRecipeCaptureBody_pkey" PRIMARY KEY ("runId", "position"),
    CONSTRAINT "ImporterRecipeCaptureBody_runId_fkey" FOREIGN KEY ("runId")
        REFERENCES "ImporterRecipeCaptureRun"("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TRIGGER "ImporterRecipeCaptureBody_immutable"
    BEFORE UPDATE ON "ImporterRecipeCaptureBody"
    FOR EACH ROW EXECUTE FUNCTION reject_importer_recipe_capture_change();

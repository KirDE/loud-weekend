-- Bound large retained bodies to the exact sealed, opted-in archive entry.
BEGIN;

-- Prisma selects the migration schema. Capture it for the trigger, with temporary tables searched last.
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

ALTER TABLE "ImporterRecipeCaptureBody"
    DROP CONSTRAINT "ImporterRecipeCaptureBody_body_check",
    ADD CONSTRAINT "ImporterRecipeCaptureBody_body_check" CHECK (octet_length("body") <= 1048576);

CREATE FUNCTION check_importer_archive_entry_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF octet_length(NEW."body") > 1048576 OR NEW."position" <> 0 OR NOT EXISTS (
        SELECT 1
        FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        CROSS JOIN LATERAL (SELECT run."manifest" #> '{documents,0}' AS document) proof
        WHERE run."id" = NEW."runId"
            AND draft."recipe" #>> '{steps,0,access,kind}' = 'entry'
            AND draft."recipe" #> '{steps,0,access,maxBytes}' = '1048576'::jsonb
            AND jsonb_typeof(draft."recipe" #> '{steps,0,archiveWatch}') = 'object'
            AND run."manifest" -> 'version' = '2'::jsonb
            AND jsonb_typeof(run."manifest" -> 'archiveWatch') = 'object'
            AND proof.document ->> 'format' = 'html'
            AND proof.document ->> 'url' = (draft."binding" ->> 'origin') || (draft."binding" ->> 'entryPath')
            AND proof.document -> 'maxBytes' = '1048576'::jsonb
            AND proof.document -> 'bytes' = to_jsonb(octet_length(NEW."body"))
            AND proof.document ->> 'sha256' = encode(sha256(NEW."body"), 'hex')
    ) THEN
        RAISE EXCEPTION 'Oversized recipe capture requires its exact sealed archive entry'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "ImporterRecipeCaptureBody_archive_bound"
    BEFORE INSERT ON "ImporterRecipeCaptureBody"
    FOR EACH ROW WHEN (octet_length(NEW."body") > 524288)
    EXECUTE FUNCTION check_importer_archive_entry_body();

COMMIT;

-- Reviewed facts of an edition are camping, arrival and venue, as lib/ingestion/edition-facts.ts lists them.
-- The guard of large pages knew only camping, so a large official page could not supply the other two.
-- This adds them to that one condition in the installed guard and keeps the rest of its text.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

DO $migration$
DECLARE
    camping_only constant text := 'proof.approval #>> ''{authority,evidenceAuthority,camping,sha256}'')';
    every_kind constant text := 'proof.approval #>> ''{authority,evidenceAuthority,camping,sha256}'',
                proof.approval #>> ''{authority,evidenceAuthority,arrival,sha256}'',
                proof.approval #>> ''{authority,evidenceAuthority,venue,sha256}'')';
    guard constant regprocedure := 'check_importer_program_pages()'::regprocedure;
    definition constant text := pg_get_functiondef(guard);
BEGIN
    IF cardinality(string_to_array(definition, camping_only)) <> 2 THEN
        RAISE EXCEPTION '% must check the verifier of camping facts exactly once', guard;
    END IF;
    EXECUTE replace(definition, camping_only, every_kind);
END;
$migration$;

COMMIT;

-- The overview is the fourth kind of reviewed facts in lib/ingestion/edition-facts.ts. The guard of large pages
-- must know its verifier like the other three, see 20261227220000_large_fact_pages.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

DO $migration$
DECLARE
    until_venue constant text := 'proof.approval #>> ''{authority,evidenceAuthority,venue,sha256}'')';
    with_overview constant text := 'proof.approval #>> ''{authority,evidenceAuthority,venue,sha256}'',
                proof.approval #>> ''{authority,evidenceAuthority,overview,sha256}'')';
    guard constant regprocedure := 'check_importer_program_pages()'::regprocedure;
    definition constant text := pg_get_functiondef(guard);
BEGIN
    IF cardinality(string_to_array(definition, until_venue)) <> 2 THEN
        RAISE EXCEPTION '% must check the verifier of venue facts exactly once', guard;
    END IF;
    EXECUTE replace(definition, until_venue, with_overview);
END;
$migration$;

COMMIT;

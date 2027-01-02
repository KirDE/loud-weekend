-- The guard of large pages must know the verifier of ticket categories too, see 20261227220000_large_fact_pages.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

DO $migration$
DECLARE
    until_sale_start constant text := 'proof.approval #>> ''{authority,evidenceAuthority,saleStart,sha256}'')';
    with_categories constant text := 'proof.approval #>> ''{authority,evidenceAuthority,saleStart,sha256}'',
                proof.approval #>> ''{authority,evidenceAuthority,ticketCategories,sha256}'')';
    guard constant regprocedure := 'check_importer_program_pages()'::regprocedure;
    definition constant text := pg_get_functiondef(guard);
BEGIN
    IF cardinality(string_to_array(definition, until_sale_start)) <> 2 THEN
        RAISE EXCEPTION '% must check the verifier of the sale start exactly once', guard;
    END IF;
    EXECUTE replace(definition, until_sale_start, with_categories);
END;
$migration$;

COMMIT;

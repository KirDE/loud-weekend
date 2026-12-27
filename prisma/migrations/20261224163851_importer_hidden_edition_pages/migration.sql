-- The importer may use a hidden new edition that waits for its first observation, as lib/catalog/new-edition.ts
-- says. The guards of large and declared pages accepted only a current edition, so such a festival could not go
-- online. This changes that one condition in the installed guards and keeps the rest of their text.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

DO $migration$
DECLARE
    current_edition constant text := 'edition."recordState" = ''CURRENT''';
    imported_edition constant text := '(' || current_edition || ' OR edition."recordState" = ''TRACKING''
            AND EXISTS (SELECT 1 FROM "EditionProvenance" evidence
                WHERE evidence."editionId" = edition.id AND evidence.field = ''onboarding''))';
    guard regprocedure;
    definition text;
BEGIN
    FOREACH guard IN ARRAY ARRAY[
        'check_importer_archive_program_body()',
        'check_importer_required_html_program_body()',
        'check_importer_program_pages()'
    ]::regprocedure[] LOOP
        definition := pg_get_functiondef(guard);
        IF cardinality(string_to_array(definition, current_edition)) <> 2 THEN
            RAISE EXCEPTION '% must check the edition exactly once', guard;
        END IF;
        EXECUTE replace(definition, current_edition, imported_edition);
    END LOOP;
END;
$migration$;

COMMIT;

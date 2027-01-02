-- The announced start of the general ticket sale, reviewed like the other facts of an edition.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

CREATE TABLE "EditionSaleStart" (
    "editionId" TEXT NOT NULL,
    "editionYear" INTEGER NOT NULL,
    "countryCode" CHAR(2) NOT NULL,
    "organizerHost" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "checkedOn" DATE NOT NULL,
    "opensOn" DATE NOT NULL,
    "opensAt" TEXT,

    CONSTRAINT "EditionSaleStart_pkey" PRIMARY KEY ("editionId"),
    CONSTRAINT "EditionSaleStart_opensAt_check" CHECK ("opensAt" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);

ALTER TABLE "EditionSaleStart" ADD CONSTRAINT "EditionSaleStart_editionId_fkey"
    FOREIGN KEY ("editionId") REFERENCES "FestivalEdition"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The guard of large pages must know the verifier of this kind too, see 20261227220000_large_fact_pages.
DO $migration$
DECLARE
    until_overview constant text := 'proof.approval #>> ''{authority,evidenceAuthority,overview,sha256}'')';
    with_sale_start constant text := 'proof.approval #>> ''{authority,evidenceAuthority,overview,sha256}'',
                proof.approval #>> ''{authority,evidenceAuthority,saleStart,sha256}'')';
    guard constant regprocedure := 'check_importer_program_pages()'::regprocedure;
    definition constant text := pg_get_functiondef(guard);
BEGIN
    IF cardinality(string_to_array(definition, until_overview)) <> 2 THEN
        RAISE EXCEPTION '% must check the verifier of overview facts exactly once', guard;
    END IF;
    EXECUTE replace(definition, until_overview, with_sale_start);
END;
$migration$;

COMMIT;

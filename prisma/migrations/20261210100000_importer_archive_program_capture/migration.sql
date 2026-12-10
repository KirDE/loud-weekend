-- Admit the larger V3 document only for a sealed, approved executable archive entry.
BEGIN;

SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

CREATE OR REPLACE FUNCTION check_importer_archive_entry_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    -- The V3 check needs the approval receipt and result row from this same transaction.
    IF NEW."position" = 0 AND EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run."id" = NEW."runId" AND run."manifest" -> 'version' = '3'::jsonb
            AND draft."binding" -> 'entryMaxBytes' = '1048576'::jsonb
    ) THEN
        RETURN NEW;
    END IF;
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
            AND (
                NOT (draft."binding" ? 'entryFetchPath') OR (
                    proof.document #>> '{acquisition,requestedUrl}' =
                        (draft."binding" ->> 'origin') || (draft."binding" ->> 'entryFetchPath')
                    AND proof.document #> '{acquisition,finalUrl}' = proof.document #> '{acquisition,requestedUrl}'
                    AND proof.document #> '{acquisition,redirects}' = '[]'::jsonb
                    AND proof.document #> '{acquisition,status}' = '200'::jsonb
                )
            )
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

-- JSONB drops member order. Use the existing V3 seal order for this one-document archive shape.
-- The approved path, media type, failure code and hashes have no non-ASCII string escapes.
CREATE FUNCTION importer_archive_program_manifest_text(manifest jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path FROM CURRENT AS $$
    WITH parts AS (
        SELECT manifest #> '{documents,0}' AS doc, manifest -> 'programResult' AS result
    ), fields AS (
        SELECT doc, doc -> 'acquisition' AS access, result, result -> 'outcome' AS outcome FROM parts
    )
    SELECT concat(
        '{"version":3,"engine":', coalesce(manifest -> 'engine', 'null'),
        ',"pairSha256":', coalesce(manifest -> 'pairSha256', 'null'),
        ',"expiresAt":', coalesce(manifest -> 'expiresAt', 'null'),
        ',"documents":[{"url":', coalesce(doc -> 'url', 'null'),
        ',"format":', coalesce(doc -> 'format', 'null'),
        ',"observedAt":', coalesce(doc -> 'observedAt', 'null'),
        ',"bytes":', coalesce(doc -> 'bytes', 'null'),
        ',"sha256":', coalesce(doc -> 'sha256', 'null'),
        ',"acquisition":{"requestedUrl":', coalesce(access -> 'requestedUrl', 'null'),
        ',"finalUrl":', coalesce(access -> 'finalUrl', 'null'),
        ',"redirects":[],"status":200,"contentType":', coalesce(access -> 'contentType', 'null'),
        '},"maxBytes":1048576}],"programSha256":', coalesce(manifest -> 'programSha256', 'null'),
        CASE WHEN result IS NULL THEN '' ELSE concat(
            ',"programResult":{"bytes":', coalesce(result -> 'bytes', 'null'),
            ',"sha256":', coalesce(result -> 'sha256', 'null'),
            ',"outcome":{"status":', coalesce(outcome -> 'status', 'null'),
            CASE WHEN outcome ->> 'status' = 'candidate'
                THEN concat(',"diagnostic":', coalesce(outcome -> 'diagnostic', 'null'))
                ELSE concat(',"reason":', coalesce(outcome -> 'reason', 'null'))
            END,
            '}}'
        ) END,
        '}'
    ) FROM fields;
$$;

CREATE FUNCTION check_importer_archive_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run."id" = NEW."runId" AND run."manifest" -> 'version' = '3'::jsonb
            AND draft."binding" -> 'entryMaxBytes' = '1048576'::jsonb
    ) THEN
        RETURN NEW;
    END IF;
    IF NEW."position" NOT IN (0, 1) OR NOT EXISTS (
        SELECT 1
        FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        JOIN "FestivalSource" source ON source.id = run."sourceId"
        JOIN "FestivalEdition" edition ON edition.id = source."editionId"
        JOIN "ImporterRecipeActivation" active
            ON active."sourceId" = run."sourceId" AND active.revision = run.revision
        JOIN "AdminAuditEntry" receipt
            ON receipt."resourceKey" = run."sourceId"
            AND receipt.action = 'importer.recipe.selection.changed'
            AND receipt."actorLabel" = 'importer-recipe-operator'
            AND receipt."actorId" IS NOT NULL
            AND receipt.metadata ->> 'selectionIntentProgramV1' ~ '^[0-9a-f]{64}$'
            AND receipt."afterValue" -> 'revision' = to_jsonb(run.revision)
            AND receipt."afterValue" -> 'generation' = to_jsonb(active.generation)
            AND receipt."afterValue" ->> 'editionId' = draft."editionId"
        CROSS JOIN LATERAL (
            SELECT run."manifest" #> '{documents,0}' AS doc,
                run."manifest" -> 'programResult' AS result,
                receipt."afterValue" -> 'programProof' AS approval,
                importer_archive_program_manifest_text(run."manifest") AS seal
        ) proof
        JOIN "AdminAuditEntry" registration ON registration.id = proof.approval ->> 'registrationAuditId'
        JOIN "AdminAuditEntry" scope ON scope.id = proof.approval ->> 'authorityAuditId'
        LEFT JOIN "RecipeAttemptPin" pin ON pin.id = run."attemptPinId"
        JOIN "ImporterRecipeCaptureBody" entry ON entry."runId" = run.id AND entry.position = 0
        LEFT JOIN "ImporterRecipeCaptureBody" result ON result."runId" = run.id AND result.position = 1
        WHERE run.id = NEW."runId"
            AND source.enabled AND source."configurationBackfilledAt" IS NOT NULL
            AND source."cadenceSeconds" > 0
            AND source."editionId" = draft."editionId" AND edition."festivalId" = source."festivalId"
            AND edition."recordState" = 'CURRENT' AND edition.year = source."editionYear"
            AND draft."binding" -> 'editionYear' = to_jsonb(source."editionYear")
            AND source."parserKey" = 'manual_review' AND source.strategies = ARRAY['manual_review']::text[]
            AND source."fetchUrl" IS NULL AND source."followLinkPattern" IS NULL
            AND (source."requestHeaders" IS NULL OR source."requestHeaders" = 'null'::jsonb)
            AND registration.action = 'importer.recipe.draft.registered'
            AND registration."actorLabel" = 'importer-recipe-operator'
            AND registration."actorId" IS NOT NULL AND registration."resourceKey" = run."sourceId"
            AND registration."afterValue" -> 'revision' = to_jsonb(run.revision)
            AND registration."afterValue" ->> 'editionId' = draft."editionId"
            AND registration."afterValue" -> 'programSha256' = run."manifest" -> 'programSha256'
            AND scope.action = 'importer.recipe.source-scope.reviewed'
            AND scope."actorLabel" = 'importer-recipe-operator'
            AND scope."actorId" IS NOT NULL AND scope."resourceKey" = run."sourceId"
            AND scope.metadata -> 'revision' = to_jsonb(run.revision)
            AND scope.metadata ->> 'editionId' = draft."editionId"
            AND scope."afterValue" -> 'version' = '1'::jsonb
            AND scope."afterValue" ->> 'transport' = 'directEntry'
            AND scope."afterValue" -> 'fields' = '[]'::jsonb
            AND scope."afterValue" -> 'effects' = '["manualReview"]'::jsonb
            AND scope."afterValue" -> 'pairSha256' = run."manifest" -> 'pairSha256'
            AND NOT EXISTS (
                SELECT 1 FROM "AdminAuditEntry" newer
                WHERE newer.action = scope.action AND newer."resourceKey" = scope."resourceKey"
                    AND newer.target = scope.target
                    AND (newer."createdAt", newer.id) > (scope."createdAt", scope.id)
            )
            AND proof.approval -> 'pairSha256' = run."manifest" -> 'pairSha256'
            AND proof.approval -> 'programSha256' = run."manifest" -> 'programSha256'
            AND proof.approval #>> '{authority,profile}' = 'candidate'
            AND proof.approval #> '{authority,allowedFields}' = '[]'::jsonb
            AND proof.approval #> '{authority,evidenceAuthority}' = '{"archiveOnly":true}'::jsonb
            AND proof.approval #>> '{authority,sourceUrl}' = source.url
            AND proof.approval #>> '{authority,festivalSlug}' = source."festivalSlug"
            AND proof.approval #> '{authority,editionYear}' = to_jsonb(source."editionYear")
            AND draft."recipe" -> 'version' = '2'::jsonb
            AND draft."recipe" ->> 'engine' = 'quickjs-wasm-v1'
            AND run."manifest" -> 'engine' = draft."recipe" -> 'engine'
            AND run."manifest" ->> 'programSha256' =
                encode(sha256(convert_to(draft."recipe" ->> 'source', 'UTF8')), 'hex')
            AND draft."binding" -> 'entryMaxBytes' = '1048576'::jsonb
            AND NOT (draft."binding" ?| ARRAY['linkedText', 'linkedHtml'])
            AND draft."binding" -> 'documentPaths' = jsonb_build_array(draft."binding" -> 'entryPath')
            AND run."manifest" -> 'documents' = jsonb_build_array(proof.doc)
            AND proof.doc ->> 'format' = 'html'
            AND proof.doc ->> 'url' = source.url
            AND source.url = (draft."binding" ->> 'origin') || (draft."binding" ->> 'entryPath')
            AND proof.doc #>> '{acquisition,requestedUrl}' =
                (draft."binding" ->> 'origin') || coalesce(
                    draft."binding" ->> 'entryFetchPath', draft."binding" ->> 'entryPath'
                )
            AND proof.doc #> '{acquisition,finalUrl}' = proof.doc #> '{acquisition,requestedUrl}'
            AND proof.doc #> '{acquisition,contentType}' IN ('null', '"text/html"', '"application/xhtml+xml"')
            AND proof.doc -> 'maxBytes' = '1048576'::jsonb
            AND proof.doc -> 'bytes' = to_jsonb(octet_length(entry.body))
            AND proof.doc ->> 'sha256' = encode(sha256(entry.body), 'hex')
            AND run."manifest" ->> 'expiresAt' = to_char(run."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND proof.doc ->> 'observedAt' <= to_char(run."recordedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND run."expiresAt" <= ((proof.doc ->> 'observedAt')::timestamptz AT TIME ZONE 'UTC') +
                CASE WHEN proof.result IS NULL OR proof.result #> '{outcome,diagnostic}' = 'false'::jsonb
                    THEN interval '8 days' ELSE interval '7 days' END
            AND proof.seal::jsonb = run."manifest"
            AND run."manifestSha256" = encode(sha256(convert_to(proof.seal, 'UTF8')), 'hex')
            AND (
                (
                    NEW."position" = 0 AND run."attemptPinId" IS NULL AND proof.result IS NULL AND result.body IS NULL
                    AND run."recordedBy" = receipt."actorId"
                    AND proof.approval #>> '{controlCapture,id}' = run.id
                    AND proof.approval #>> '{controlCapture,manifestSha256}' = run."manifestSha256"
                    AND proof.approval #> '{controlCapture,expiresAt}' = run."manifest" -> 'expiresAt'
                    AND receipt."afterValue" #> '{documents,0,url}' = proof.doc -> 'url'
                    AND receipt."afterValue" #> '{documents,0,sha256}' = proof.doc -> 'sha256'
                    AND receipt."afterValue" #> '{documents,0,observedAt}' = proof.doc -> 'observedAt'
                ) OR (
                    run."recordedBy" = 'runtime:recipe-importer' AND pin.id = source."leaseRecipeAttemptId"
                    AND pin.generation = active.generation AND pin.revision = run.revision
                    AND proof.doc ->> 'observedAt' >= to_char(pin."claimedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    AND source."leaseRecipeGeneration" = active.generation
                    AND source."leaseRecipeRevision" = run.revision
                    AND source."leaseExpiresAt" > run."recordedAt"
                    AND octet_length(result.body) BETWEEN 1 AND 131200
                    AND proof.result -> 'bytes' = to_jsonb(octet_length(result.body))
                    AND proof.result ->> 'sha256' = encode(sha256(result.body), 'hex')
                    AND (
                        (proof.result #>> '{outcome,status}' = 'candidate'
                            AND jsonb_typeof(proof.result #> '{outcome,diagnostic}') = 'boolean')
                        OR (proof.result #>> '{outcome,status}' = 'failed'
                            AND proof.result #>> '{outcome,reason}' ~ '^[A-Za-z][A-Za-z0-9]{0,79}$')
                    )
                )
            )
    ) THEN
        RAISE EXCEPTION 'Oversized executable recipe capture requires its exact sealed approved archive entry'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_archive_program_bound"
    AFTER INSERT ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION check_importer_archive_program_body();

COMMIT;

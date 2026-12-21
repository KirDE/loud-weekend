-- Existing V2 archive rules and both specialized V3 authorization checks remain in force.
-- Both V3 declarations authorize 2 MiB on the exact approved HTML role.
-- The sealed value must still match the immutable binding, including legacy 1048576.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

ALTER TABLE "ImporterRecipeCaptureBody"
    DROP CONSTRAINT "ImporterRecipeCaptureBody_body_check",
    ADD CONSTRAINT "ImporterRecipeCaptureBody_body_check" CHECK (octet_length("body") <= 2097152);

CREATE OR REPLACE FUNCTION check_importer_archive_entry_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    -- The V3 check needs the approval receipt and result row from this same transaction.
    IF EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run."id" = NEW."runId" AND run."manifest" -> 'version' = '3'::jsonb
            AND draft.recipe -> 'version' = '2'::jsonb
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

-- Keep the reconstructed seal valid JSON even for missing keys. Its equality and digest
-- checks then reject the forged descriptor with the constraint's normal error (23514).
CREATE OR REPLACE FUNCTION importer_archive_program_manifest_text(manifest jsonb) RETURNS text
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
        '},"maxBytes":', coalesce(doc -> 'maxBytes', 'null'),
        '}],"programSha256":', coalesce(manifest -> 'programSha256', 'null'),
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

CREATE OR REPLACE FUNCTION check_importer_archive_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run."id" = NEW."runId" AND run."manifest" -> 'version' = '3'::jsonb
            AND draft.binding -> 'entryMaxBytes' IN ('1048576'::jsonb, '2097152'::jsonb)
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
            AND draft.binding -> 'entryMaxBytes' IN ('1048576'::jsonb, '2097152'::jsonb)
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
            AND proof.doc -> 'maxBytes' = draft.binding -> 'entryMaxBytes'
            AND octet_length(entry.body) BETWEEN 1 AND 2097152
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

-- Use the V3 protocol's member order. Body digests are computed separately from this envelope digest.
CREATE OR REPLACE FUNCTION importer_required_html_manifest_text(manifest jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path FROM CURRENT AS $$
    WITH parts AS (
        SELECT doc, doc -> 'acquisition' AS access, position
        FROM jsonb_array_elements(manifest -> 'documents') WITH ORDINALITY AS captured(doc, position)
    ), documents AS (
        SELECT string_agg(concat(
            '{"url":', coalesce(doc -> 'url', 'null'), ',"format":', coalesce(doc -> 'format', 'null'),
            ',"observedAt":', coalesce(doc -> 'observedAt', 'null'),
            ',"bytes":', coalesce(doc -> 'bytes', 'null'), ',"sha256":', coalesce(doc -> 'sha256', 'null'),
            ',"acquisition":{"requestedUrl":', coalesce(access -> 'requestedUrl', 'null'),
            ',"finalUrl":', coalesce(access -> 'finalUrl', 'null'),
            ',"redirects":[],"status":200,"contentType":', coalesce(access -> 'contentType', 'null'), '}',
            CASE WHEN position = 2 THEN concat(',"maxBytes":', coalesce(doc -> 'maxBytes', 'null'))
                ELSE '' END, '}'
        ), ',' ORDER BY position) AS items FROM parts
    ), result AS (
        SELECT manifest -> 'programResult' AS payload, manifest #> '{programResult,outcome}' AS outcome,
            manifest #> '{linkedHtml,0}' AS child
    )
    SELECT concat('{"version":3,"engine":', coalesce(manifest -> 'engine', 'null'),
        ',"pairSha256":', coalesce(manifest -> 'pairSha256', 'null'),
        ',"expiresAt":', coalesce(manifest -> 'expiresAt', 'null'), ',"documents":[', items, ']',
        ',"programSha256":', coalesce(manifest -> 'programSha256', 'null'),
        CASE WHEN payload IS NULL THEN '' ELSE concat(
            ',"programResult":{"bytes":', coalesce(payload -> 'bytes', 'null'),
            ',"sha256":', coalesce(payload -> 'sha256', 'null'),
            ',"outcome":{"status":', coalesce(outcome -> 'status', 'null'),
            CASE WHEN outcome ->> 'status' = 'candidate'
                THEN concat(',"diagnostic":', coalesce(outcome -> 'diagnostic', 'null'))
                ELSE concat(',"reason":', coalesce(outcome -> 'reason', 'null')) END, '}}') END,
        ',"linkedHtml":[{"role":', coalesce(child -> 'role', 'null'),
        ',"outcome":"approved","url":', coalesce(child -> 'url', 'null'), '}]}'
    ) FROM documents, result;
$$;

CREATE OR REPLACE FUNCTION check_importer_required_html_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run.id = NEW."runId"
            AND draft.binding #>> '{linkedHtml,children,0,kind}' = 'requiredDocument'
            AND draft.binding #> '{linkedHtml,children,0,maxBytes}' IN ('1048576'::jsonb, '2097152'::jsonb)
    ) THEN
        -- Other executable slots have a separate deferred guard. V1/V2 retain their old restriction.
        IF NEW.position = 1 AND octet_length(NEW.body) > 524288 AND NOT EXISTS (
            SELECT 1 FROM "ImporterRecipeCaptureRun" run
            JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
            WHERE run.id = NEW."runId" AND run.manifest -> 'version' = '3'::jsonb
                AND draft.recipe -> 'version' = '2'::jsonb
        ) THEN
            RAISE EXCEPTION 'Oversized recipe capture requires its exact sealed archive entry'
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        JOIN "FestivalSource" source ON source.id = run."sourceId"
        JOIN "FestivalEdition" edition ON edition.id = source."editionId"
        JOIN "ImporterRecipeActivation" active
            ON active."sourceId" = run."sourceId" AND active.revision = run.revision
        JOIN "AdminAuditEntry" receipt ON receipt."resourceKey" = run."sourceId"
            AND receipt.action = 'importer.recipe.selection.changed'
            AND receipt."actorLabel" = 'importer-recipe-operator' AND receipt."actorId" IS NOT NULL
            AND receipt.metadata ->> 'selectionIntentProgramV1' ~ '^[0-9a-f]{64}$'
            AND receipt."afterValue" -> 'revision' = to_jsonb(run.revision)
            AND receipt."afterValue" -> 'generation' = to_jsonb(active.generation)
            AND receipt."afterValue" ->> 'editionId' = draft."editionId"
        CROSS JOIN LATERAL (
            SELECT run.manifest #> '{documents,0}' AS entry, run.manifest #> '{documents,1}' AS child,
                run.manifest -> 'programResult' AS result, receipt."afterValue" -> 'programProof' AS approval,
                draft.binding #> '{linkedHtml,children,0}' AS required,
                importer_required_html_manifest_text(run.manifest) AS seal
        ) proof
        JOIN "AdminAuditEntry" registration ON registration.id = proof.approval ->> 'registrationAuditId'
        JOIN "AdminAuditEntry" scope ON scope.id = proof.approval ->> 'authorityAuditId'
        LEFT JOIN "RecipeAttemptPin" pin ON pin.id = run."attemptPinId"
        LEFT JOIN "ImporterRecipeCaptureBody" result ON result."runId" = run.id AND result.position = 2
        WHERE run.id = NEW."runId"
            AND source.enabled AND source."configurationBackfilledAt" IS NOT NULL
            AND source."cadenceSeconds" > 0 AND edition."recordState" = 'CURRENT'
            AND source."editionId" = draft."editionId" AND edition."festivalId" = source."festivalId"
            AND edition.year = source."editionYear" AND draft.binding -> 'editionYear' = to_jsonb(edition.year)
            AND source."fetchUrl" IS NULL AND source."followLinkPattern" IS NULL
            AND (source."requestHeaders" IS NULL OR source."requestHeaders" = 'null'::jsonb)
            AND registration.action = 'importer.recipe.draft.registered'
            AND registration."actorLabel" = 'importer-recipe-operator' AND registration."actorId" IS NOT NULL
            AND registration."resourceKey" = run."sourceId"
            AND registration."afterValue" -> 'revision' = to_jsonb(run.revision)
            AND registration."afterValue" ->> 'editionId' = draft."editionId"
            AND registration."afterValue" -> 'programSha256' = run.manifest -> 'programSha256'
            AND scope.action = 'importer.recipe.source-scope.reviewed'
            AND scope."actorLabel" = 'importer-recipe-operator' AND scope."actorId" IS NOT NULL
            AND scope."resourceKey" = run."sourceId" AND scope.metadata -> 'revision' = to_jsonb(run.revision)
            AND scope.metadata ->> 'editionId' = draft."editionId"
            AND scope."afterValue" ->> 'transport' = 'composedDocuments'
            AND scope."afterValue" -> 'pairSha256' = run.manifest -> 'pairSha256'
            AND NOT EXISTS (
                SELECT 1 FROM "AdminAuditEntry" newer
                WHERE newer.action = scope.action AND newer."resourceKey" = scope."resourceKey"
                    AND newer.target = scope.target
                    AND (newer."createdAt", newer.id) > (scope."createdAt", scope.id)
            )
            AND run.manifest -> 'version' = '3'::jsonb
            AND proof.approval -> 'pairSha256' = run.manifest -> 'pairSha256'
            AND proof.approval -> 'programSha256' = run.manifest -> 'programSha256'
            AND proof.approval #>> '{authority,profile}' = 'candidate'
            AND proof.approval #>> '{authority,sourceUrl}' = source.url
            AND proof.approval #>> '{authority,festivalSlug}' = source."festivalSlug"
            AND proof.approval #> '{authority,editionYear}' = to_jsonb(edition.year)
            AND proof.approval #> '{authority,evidenceAuthority,storedVerification,documentRoles,ticketStatus}' =
                proof.required -> 'role'
            AND proof.approval #> '{authority,evidenceAuthority,storedVerification,documentRoles,ticketsUrl}' =
                proof.required -> 'role'
            AND proof.approval #>> '{authority,evidenceAuthority,storedVerification,sha256}' =
                scope."afterValue" ->> 'verificationSha256'
            AND scope."afterValue" ->> 'verificationSha256' =
                encode(sha256(convert_to(draft.recipe ->> 'verification', 'UTF8')), 'hex')
            AND draft.recipe -> 'version' = '2'::jsonb AND draft.recipe ->> 'engine' = 'quickjs-wasm-v1'
            AND run.manifest -> 'engine' = draft.recipe -> 'engine'
            AND run.manifest ->> 'programSha256' = encode(sha256(convert_to(draft.recipe ->> 'source', 'UTF8')), 'hex')
            AND NOT (draft.binding ?| ARRAY['linkedText', 'entryFetchPath', 'entryMaxBytes'])
            AND draft.binding #> '{linkedHtml,children}' = jsonb_build_array(proof.required)
            AND proof.required ->> 'kind' = 'requiredDocument'
            AND proof.required -> 'maxBytes' IN ('1048576'::jsonb, '2097152'::jsonb)
            AND proof.child -> 'maxBytes' = proof.required -> 'maxBytes'
            AND proof.required ->> 'targetPath' <> draft.binding ->> 'entryPath'
            AND draft.binding -> 'documentPaths' @> jsonb_build_array(
                draft.binding -> 'entryPath', proof.required -> 'targetPath')
            AND jsonb_array_length(draft.binding -> 'documentPaths') = 2
            AND proof.entry ->> 'url' = source.url
            AND source.url = (draft.binding ->> 'origin') || (draft.binding ->> 'entryPath')
            AND proof.child ->> 'url' = (draft.binding ->> 'origin') || (proof.required ->> 'targetPath')
            AND run.manifest -> 'linkedHtml' = jsonb_build_array(jsonb_build_object(
                'role', proof.required -> 'role', 'outcome', 'approved', 'url', proof.child -> 'url'))
            AND run.manifest -> 'documents' = jsonb_build_array(proof.entry, proof.child)
            AND proof.child ->> 'observedAt' >= proof.entry ->> 'observedAt'
            AND run.manifest ->> 'expiresAt' = to_char(run."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND proof.child ->> 'observedAt' <= to_char(run."recordedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND run."expiresAt" <= ((proof.entry ->> 'observedAt')::timestamptz AT TIME ZONE 'UTC') +
                CASE WHEN proof.result IS NULL OR proof.result #> '{outcome,diagnostic}' = 'false'::jsonb
                    THEN interval '8 days' ELSE interval '7 days' END
            AND proof.seal::jsonb = run.manifest
            AND run."manifestSha256" = encode(sha256(convert_to(proof.seal, 'UTF8')), 'hex')
            AND 2 = (
                SELECT count(*) FROM (VALUES
                    (0, proof.entry, 1048576),
                    (1, proof.child, 2097152))
                    doc(slot, descriptor, cap)
                JOIN "ImporterRecipeCaptureBody" body ON body."runId" = run.id AND body.position = doc.slot
                WHERE octet_length(body.body) BETWEEN 1 AND doc.cap
                    AND doc.descriptor ->> 'format' = 'html'
                    AND doc.descriptor #> '{acquisition,requestedUrl}' = doc.descriptor -> 'url'
                    AND doc.descriptor #> '{acquisition,finalUrl}' = doc.descriptor -> 'url'
                    AND doc.descriptor #> '{acquisition,contentType}' IN ('"text/html"', '"application/xhtml+xml"')
                    AND doc.descriptor -> 'bytes' = to_jsonb(octet_length(body.body))
                    AND doc.descriptor ->> 'sha256' = encode(sha256(body.body), 'hex')
            )
            AND (
                (
                    NEW.position IN (0, 1) AND run."attemptPinId" IS NULL AND proof.result IS NULL
                    AND result.body IS NULL AND run."recordedBy" = receipt."actorId"
                    AND proof.approval #>> '{controlCapture,id}' = run.id
                    AND proof.approval #>> '{controlCapture,manifestSha256}' = run."manifestSha256"
                    AND proof.approval #> '{controlCapture,expiresAt}' = run.manifest -> 'expiresAt'
                    AND receipt."afterValue" -> 'documents' = run.manifest -> 'documents'
                ) OR (
                    NEW.position IN (0, 1, 2) AND run."recordedBy" = 'runtime:recipe-importer'
                    AND pin.id = source."leaseRecipeAttemptId" AND pin.generation = active.generation
                    AND pin.revision = run.revision AND pin."catalogueContext" -> 'version' = '4'::jsonb
                    AND proof.entry ->> 'observedAt' >= to_char(pin."claimedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    AND source."leaseRecipeGeneration" = active.generation
                    AND source."leaseRecipeRevision" = run.revision
                    AND source."leaseExpiresAt" > run."recordedAt"
                    AND octet_length(result.body) BETWEEN 1 AND 131200
                    AND proof.result -> 'bytes' = to_jsonb(octet_length(result.body))
                    AND proof.result ->> 'sha256' = encode(sha256(result.body), 'hex')
                    AND (
                        (proof.result #>> '{outcome,status}' = 'candidate'
                            AND proof.result #> '{outcome,diagnostic}' = 'false'::jsonb)
                        OR (proof.result #>> '{outcome,status}' = 'failed'
                            AND proof.result #>> '{outcome,reason}' ~ '^[A-Za-z][A-Za-z0-9]{0,79}$')
                    )
                )
            )
    ) THEN
        RAISE EXCEPTION 'Oversized required HTML capture requires its exact sealed approved child'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

-- Reproduce the V3 key order after JSONB storage. Arrays retain their sealed order.
CREATE FUNCTION importer_program_seal(value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path FROM CURRENT AS $$
DECLARE
    fields text[];
BEGIN
    IF jsonb_typeof(value) = 'array' THEN
        RETURN (SELECT concat('[', string_agg(importer_program_seal(item), ',' ORDER BY n), ']')
            FROM jsonb_array_elements(value) WITH ORDINALITY AS a(item, n));
    END IF;
    IF jsonb_typeof(value) <> 'object' THEN RETURN value::text; END IF;
    fields := CASE
        WHEN value ? 'version' THEN ARRAY['version','engine','pairSha256','expiresAt','documents',
            'programSha256','programResult','linkedHtml','pageSequence']
        WHEN value ? 'role' THEN ARRAY['role','outcome','url']
        WHEN value ? 'url' THEN ARRAY['url','format','observedAt','bytes','sha256','acquisition']
        WHEN value ? 'requestedUrl' THEN ARRAY['requestedUrl','finalUrl','redirects','status','contentType','logo']
        WHEN value ? 'bytes' THEN ARRAY['bytes','sha256','outcome']
        ELSE ARRAY['status','diagnostic','reason','dateSelector','startDate','endDate','primaryStatement']
    END;
    RETURN (SELECT concat('{', string_agg(to_jsonb(k)::text || ':' || importer_program_seal(value -> k),
        ',' ORDER BY n), '}') FROM unnest(fields) WITH ORDINALITY AS f(k,n) WHERE value ? k);
END;
$$;

-- Check the complete logical pages, including pages spanning a UTF-8 chunk boundary, after all rows exist.
CREATE FUNCTION check_importer_program_pages() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
    binding_data jsonb;
    capture "ImporterRecipeCaptureRun"%ROWTYPE;
    m jsonb;
    pages jsonb := '[]'::jsonb;
    page jsonb;
    doc jsonb;
    access jsonb;
    payload bytea;
    output bytea;
    total integer := 0;
    used integer := 0;
    charged integer := 0;
    size_bytes integer;
    slot_bytes integer;
    slot_count integer;
    result_slot integer;
    packed boolean;
    seal text;
    target jsonb;
BEGIN
    -- Also reject a small extra row appended later to a large snapshot.
    IF octet_length(NEW.body) <= 524288 AND NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureBody" WHERE "runId" = NEW."runId" AND octet_length(body) > 524288
    ) THEN RETURN NEW; END IF;
    SELECT * INTO STRICT capture FROM "ImporterRecipeCaptureRun" WHERE id = NEW."runId";
    m := capture.manifest;
    IF m -> 'version' IS DISTINCT FROM '3'::jsonb THEN RETURN NEW; END IF;
    packed := m ? 'pageSequence';
    SELECT binding INTO STRICT binding_data FROM "ImporterRecipeDraft"
        WHERE "sourceId" = capture."sourceId" AND revision = capture.revision;
    -- The dedicated guards above also validate small and failed observations for declared bindings.
    IF binding_data -> 'entryMaxBytes' IN ('1048576'::jsonb, '2097152'::jsonb) OR
       (binding_data #>> '{linkedHtml,children,0,kind}' = 'requiredDocument' AND
        binding_data #> '{linkedHtml,children,0,maxBytes}' IN ('1048576'::jsonb, '2097152'::jsonb))
    THEN RETURN NEW; END IF;

    IF packed IS DISTINCT FROM (binding_data ? 'pageSequence') OR
        jsonb_typeof(m -> 'documents') IS DISTINCT FROM 'array' OR
        jsonb_array_length(m -> 'documents') NOT BETWEEN 1 AND
            (CASE WHEN packed THEN least(96, (binding_data #>> '{pageSequence,maxPages}')::integer) ELSE 3 END)
    THEN RAISE EXCEPTION 'Invalid executable document count' USING ERRCODE = '23514'; END IF;

    IF packed THEN
        SELECT sum((part ->> 0)::integer) INTO total FROM jsonb_array_elements(m -> 'documents') part;
        IF total NOT BETWEEN 1572865 AND 3145728 OR m -> 'pageSequence' <> 'true'::jsonb THEN
            RAISE EXCEPTION 'Invalid large page sequence' USING ERRCODE = '23514';
        END IF;
        slot_bytes := 1048576;
        slot_count := (total + slot_bytes - 1) / slot_bytes;
        result_slot := 3;
        SELECT string_agg(body, ''::bytea ORDER BY position) INTO payload
            FROM "ImporterRecipeCaptureBody" WHERE "runId" = capture.id AND position < slot_count
            AND octet_length(body) = least(slot_bytes, total - position * slot_bytes);
        IF octet_length(payload) IS DISTINCT FROM total THEN
            RAISE EXCEPTION 'Invalid page storage layout' USING ERRCODE = '23514';
        END IF;
    ELSE
        slot_count := jsonb_array_length(m -> 'documents');
        result_slot := slot_count;
    END IF;

    FOR page IN SELECT * FROM jsonb_array_elements(m -> 'documents') LOOP
        IF packed THEN
            target := CASE WHEN jsonb_typeof(page -> 8) = 'string' THEN page -> 8 ELSE page -> 1 END;
            access := jsonb_build_object('requestedUrl', target, 'finalUrl', target, 'status', page -> 5,
                'redirects', page -> 6, 'contentType', page -> 7);
            IF jsonb_typeof(page -> 8) = 'object' THEN
                access := access || jsonb_build_object('logo', page -> 8);
            END IF;
            doc := jsonb_build_object('bytes', page -> 0, 'url', page -> 1, 'format', page -> 2,
                'observedAt', page -> 3, 'sha256', page -> 4, 'acquisition', access);
            IF jsonb_array_length(page) <> 8 + (page -> 8 IS NOT NULL)::integer
                OR (page -> 8 IS NOT NULL AND jsonb_typeof(page -> 8) NOT IN ('string','object'))
            THEN RAISE EXCEPTION 'Invalid compact page' USING ERRCODE = '23514'; END IF;
        ELSE
            doc := page;
            access := doc -> 'acquisition';
            SELECT body INTO payload FROM "ImporterRecipeCaptureBody"
                WHERE "runId" = capture.id AND position = jsonb_array_length(pages);
        END IF;
        size_bytes := (doc ->> 'bytes')::integer;
        IF (size_bytes BETWEEN 1 AND 1048576 AND doc -> 'bytes' = to_jsonb(size_bytes)
            AND doc ->> 'format' IN ('html', 'json', 'text')
            AND access -> 'status' = '200'::jsonb AND access -> 'redirects' = '[]'::jsonb
            AND (NOT (access ? 'logo') OR (packed AND doc ->> 'format' = 'json'
                AND access ->> 'contentType' = 'image/png'
                AND (access #>> '{logo,bytes}')::integer BETWEEN 8 AND 256000))
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pages) prev
                WHERE prev -> 'url' = doc -> 'url' OR prev -> 'observedAt' > doc -> 'observedAt')
            AND access -> 'finalUrl' = access -> 'requestedUrl'
            AND doc ->> 'observedAt' <= to_char(capture."recordedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            AND CASE WHEN pages = '[]'::jsonb THEN
                doc ->> 'url' = (binding_data ->> 'origin') || (binding_data ->> 'entryPath')
                AND access ->> 'requestedUrl' = (binding_data ->> 'origin') ||
                    coalesce(binding_data ->> 'entryFetchPath', binding_data ->> 'entryPath')
                AND doc ->> 'format' = 'html'
            ELSE access -> 'requestedUrl' = doc -> 'url' AND
                CASE
                    WHEN packed THEN EXISTS (
                        SELECT 1 FROM jsonb_array_elements(binding_data #> '{pageSequence,routes}') route
                        WHERE (route -> 'url' = doc -> 'url' AND route -> 'format' = doc -> 'format')
                           OR ((binding_data ->> 'origin') || (route ->> 'path') = doc ->> 'url'
                               AND route -> 'format' = doc -> 'format')
                           OR (starts_with(doc ->> 'url', (binding_data ->> 'origin') || (route ->> 'prefix'))
                               AND doc ->> 'format' = 'html'))
                    WHEN binding_data ? 'ticketSupplement' THEN
                        doc -> 'url' = binding_data #> '{ticketSupplement,url}' OR doc ->> 'url' =
                            (binding_data ->> 'origin') || (binding_data #>> '{ticketSupplement,primary,targetPath}')
                    WHEN binding_data ? 'linkedText' THEN doc ->> 'format' = 'text' AND doc ->> 'url' =
                        (binding_data ->> 'origin') || (binding_data #>> '{linkedText,documentPath}')
                    WHEN binding_data ?| ARRAY['linkedHtml','linkedHtmlChain'] THEN
                        doc ->> 'format' = 'html' AND starts_with(doc ->> 'url', (binding_data ->> 'origin') || '/')
                        AND m -> 'linkedHtml' @> jsonb_build_array(
                            jsonb_build_object('outcome','approved','url',doc -> 'url'))
                    ELSE false
                END
            END
            AND CASE WHEN packed THEN
                encode(sha256(substring(payload FROM used + 1 FOR size_bytes)), 'hex') = doc ->> 'sha256'
            ELSE octet_length(payload) = size_bytes AND encode(sha256(payload), 'hex') = doc ->> 'sha256' END
        ) IS NOT TRUE THEN RAISE EXCEPTION 'Invalid executable page' USING ERRCODE = '23514'; END IF;
        charged := charged + greatest(size_bytes, (access #>> '{logo,bytes}')::integer);
        IF packed AND charged > 3145728 THEN
            RAISE EXCEPTION 'Invalid page sequence budget' USING ERRCODE = '23514';
        END IF;
        used := used + size_bytes;
        pages := pages || jsonb_build_array(doc);
    END LOOP;

    SELECT body INTO output FROM "ImporterRecipeCaptureBody" WHERE "runId" = capture.id AND position = result_slot;
    m := jsonb_set(m, '{documents}', pages);
    seal := importer_program_seal(m);
    IF seal::jsonb IS DISTINCT FROM m OR encode(sha256(convert_to(seal, 'UTF8')), 'hex') <> capture."manifestSha256"
        OR (SELECT count(*) FROM "ImporterRecipeCaptureBody" WHERE "runId" = capture.id)
            <> slot_count + (m ? 'programResult')::integer
    THEN RAISE EXCEPTION 'Invalid executable capture seal' USING ERRCODE = '23514'; END IF;

    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeDraft" draft
        JOIN "FestivalSource" source ON source.id = draft."sourceId"
        JOIN "FestivalEdition" edition ON edition.id = source."editionId"
        JOIN "ImporterRecipeActivation" active
          ON active."sourceId" = source.id AND active.revision = draft.revision
        JOIN "AdminAuditEntry" receipt ON receipt."resourceKey" = source.id
          AND receipt.action = 'importer.recipe.selection.changed'
          AND receipt."actorLabel" = 'importer-recipe-operator' AND receipt."actorId" IS NOT NULL
          AND receipt.metadata ->> 'selectionIntentProgramV1' ~ '^[0-9a-f]{64}$'
          AND receipt."afterValue" -> 'revision' = to_jsonb(active.revision)
          AND receipt."afterValue" -> 'generation' = to_jsonb(active.generation)
          AND receipt."afterValue" ->> 'editionId' = draft."editionId"
        CROSS JOIN LATERAL (SELECT receipt."afterValue" -> 'programProof' AS approval) proof
        JOIN "AdminAuditEntry" registration ON registration.id = proof.approval ->> 'registrationAuditId'
        LEFT JOIN "AdminAuditEntry" scope ON scope.id = proof.approval ->> 'authorityAuditId'
        LEFT JOIN "RecipeAttemptPin" pin ON pin.id = capture."attemptPinId"
        WHERE draft."sourceId" = capture."sourceId" AND draft.revision = capture.revision
          AND source.enabled AND source."configurationBackfilledAt" IS NOT NULL AND source."cadenceSeconds" > 0
          AND source."editionId" = draft."editionId" AND edition."festivalId" = source."festivalId"
          AND edition."recordState" = 'CURRENT' AND edition.year = source."editionYear"
          AND binding_data -> 'editionYear' = to_jsonb(edition.year)
          AND source."parserKey" IS NOT NULL
          AND (source."requestHeaders" IS NULL OR source."requestHeaders" = 'null'::jsonb)
          AND source."fetchUrl" IS NOT DISTINCT FROM
              CASE WHEN binding_data -> 'registeredFetchUrl' = 'true'::jsonb
                THEN pages #>> '{0,acquisition,requestedUrl}' END
          AND (binding_data ? 'linkedText' OR source."followLinkPattern" IS NOT DISTINCT FROM
              binding_data #>> '{linkedHtml,children,0,followLinkPattern}')
          AND draft.recipe -> 'version' = '2'::jsonb AND draft.recipe ->> 'engine' = 'quickjs-wasm-v1'
          AND m -> 'engine' = draft.recipe -> 'engine'
          AND m ->> 'programSha256' = encode(sha256(convert_to(draft.recipe ->> 'source', 'UTF8')), 'hex')
          AND registration.action = 'importer.recipe.draft.registered'
          AND registration."actorLabel" = 'importer-recipe-operator' AND registration."actorId" IS NOT NULL
          AND registration."resourceKey" = source.id
          AND registration."afterValue" -> 'revision' = to_jsonb(capture.revision)
          AND registration."afterValue" ->> 'editionId' = draft."editionId"
          AND registration."afterValue" -> 'programSha256' = m -> 'programSha256'
          AND proof.approval -> 'pairSha256' = m -> 'pairSha256'
          AND proof.approval -> 'programSha256' = m -> 'programSha256'
          AND proof.approval #>> '{authority,sourceUrl}' = source.url AND source.url = pages #>> '{0,url}'
          AND proof.approval #>> '{authority,festivalSlug}' = source."festivalSlug"
          AND proof.approval #> '{authority,editionYear}' = to_jsonb(edition.year)
          AND ((NOT (proof.approval ? 'authorityAuditId') AND NOT ((proof.approval -> 'authority') ? 'profile')
              AND proof.approval #> '{authority,allowedFields}' = '["lineup"]'::jsonb
              AND NOT packed AND jsonb_array_length(pages) = 1 AND NOT (draft.recipe ? 'verification'))
            OR (scope.action = 'importer.recipe.source-scope.reviewed'
              AND scope."resourceKey" = source.id AND scope."actorLabel" = 'importer-recipe-operator'
              AND scope."actorId" IS NOT NULL AND scope.metadata -> 'revision' = to_jsonb(capture.revision)
              AND scope.metadata ->> 'editionId' = draft."editionId"
              AND scope."afterValue" -> 'pairSha256' = m -> 'pairSha256'
              AND scope."afterValue" -> 'version' = '1'::jsonb
              AND scope."afterValue" ->> 'verificationSha256' IS NOT DISTINCT FROM
                encode(sha256(convert_to(draft.recipe ->> 'verification', 'UTF8')), 'hex')
              AND scope."afterValue" ->> 'verificationSha256' IS NOT DISTINCT FROM coalesce(
                proof.approval #>> '{authority,evidenceAuthority,storedVerification,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,camping,sha256}')
              AND (NOT packed OR (scope."afterValue" ->> 'transport' = 'composedDocuments'
                AND proof.approval #> '{authority,evidenceAuthority,storedVerification,completeCandidate,pageSequence}'
                  = 'true'::jsonb))
              AND NOT EXISTS (SELECT 1 FROM "AdminAuditEntry" newer WHERE newer.action = scope.action
                AND newer."resourceKey" = scope."resourceKey" AND newer.target = scope.target
                AND (newer."createdAt", newer.id) > (scope."createdAt", scope.id))))
          AND m ->> 'expiresAt' = to_char(capture."expiresAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pages) d
            WHERE capture."expiresAt" > ((d ->> 'observedAt')::timestamptz AT TIME ZONE 'UTC') +
                CASE WHEN output IS NULL OR m #> '{programResult,outcome,diagnostic}' = 'false'::jsonb
                  OR m #>> '{programResult,outcome,status}' IN ('dates','lineup','lineupCards')
                  THEN interval '8 days' ELSE interval '7 days' END)
          AND ((capture."attemptPinId" IS NULL AND NOT (m ? 'programResult') AND output IS NULL
              AND capture."recordedBy" = receipt."actorId"
              AND proof.approval #>> '{controlCapture,id}' = capture.id
              AND proof.approval #>> '{controlCapture,manifestSha256}' = capture."manifestSha256"
              AND proof.approval #> '{controlCapture,expiresAt}' = m -> 'expiresAt'
              AND receipt."afterValue" -> 'documents' = pages)
            OR (capture."recordedBy" = 'runtime:recipe-importer' AND pin.id = source."leaseRecipeAttemptId"
              AND pin.generation = active.generation AND pin.revision = active.revision
              AND source."leaseRecipeGeneration" = active.generation AND source."leaseRecipeRevision" = active.revision
              AND source."leaseExpiresAt" > capture."recordedAt"
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(pages) d
                WHERE d ->> 'observedAt' < to_char(pin."claimedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
              AND octet_length(output) BETWEEN 1 AND 131200
              AND (m #>> '{programResult,outcome,status}' IN ('dates','lineup','lineupCards')
                OR (m #>> '{programResult,outcome,status}' = 'candidate'
                  AND jsonb_typeof(m #> '{programResult,outcome,diagnostic}') = 'boolean')
                OR (m #>> '{programResult,outcome,status}' = 'failed'
                  AND m #>> '{programResult,outcome,reason}' ~ '^[A-Za-z][A-Za-z0-9]{0,79}$'))
              AND m #> '{programResult,bytes}' = to_jsonb(octet_length(output))
              AND m #>> '{programResult,sha256}' = encode(sha256(output), 'hex')))
    ) THEN RAISE EXCEPTION 'Unapproved executable capture' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_program_pages"
    AFTER INSERT ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION check_importer_program_pages();

COMMIT;

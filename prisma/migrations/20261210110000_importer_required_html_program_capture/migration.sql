-- Allow the existing 1 MiB body limit in the explicitly approved required HTML slot.
BEGIN;

SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

DROP TRIGGER "ImporterRecipeCaptureBody_archive_bound" ON "ImporterRecipeCaptureBody";
CREATE TRIGGER "ImporterRecipeCaptureBody_archive_bound"
    BEFORE INSERT ON "ImporterRecipeCaptureBody"
    FOR EACH ROW WHEN (octet_length(NEW."body") > 524288 AND NEW."position" <> 1)
    EXECUTE FUNCTION check_importer_archive_entry_body();

-- Use the V3 protocol's member order. Body digests are computed separately from this envelope digest.
CREATE FUNCTION importer_required_html_manifest_text(manifest jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path FROM CURRENT AS $$
    WITH parts AS (
        SELECT doc, doc -> 'acquisition' AS access, position
        FROM jsonb_array_elements(manifest -> 'documents') WITH ORDINALITY AS captured(doc, position)
    ), documents AS (
        SELECT string_agg(concat(
            '{"url":', doc -> 'url', ',"format":', doc -> 'format', ',"observedAt":', doc -> 'observedAt',
            ',"bytes":', doc -> 'bytes', ',"sha256":', doc -> 'sha256',
            ',"acquisition":{"requestedUrl":', access -> 'requestedUrl',
            ',"finalUrl":', access -> 'finalUrl',
            ',"redirects":[],"status":200,"contentType":', access -> 'contentType', '}',
            CASE WHEN position = 2 THEN ',"maxBytes":1048576' ELSE '' END, '}'
        ), ',' ORDER BY position) AS items FROM parts
    ), result AS (
        SELECT manifest -> 'programResult' AS payload, manifest #> '{programResult,outcome}' AS outcome,
            manifest #> '{linkedHtml,0}' AS child
    )
    SELECT concat('{"version":3,"engine":', manifest -> 'engine', ',"pairSha256":', manifest -> 'pairSha256',
        ',"expiresAt":', manifest -> 'expiresAt', ',"documents":[', items, ']',
        ',"programSha256":', manifest -> 'programSha256',
        CASE WHEN payload IS NULL THEN '' ELSE concat(
            ',"programResult":{"bytes":', payload -> 'bytes', ',"sha256":', payload -> 'sha256',
            ',"outcome":{"status":', outcome -> 'status',
            CASE WHEN outcome ->> 'status' = 'candidate'
                THEN concat(',"diagnostic":', outcome -> 'diagnostic')
                ELSE concat(',"reason":', outcome -> 'reason') END, '}}') END,
        ',"linkedHtml":[{"role":', child -> 'role', ',"outcome":"approved","url":', child -> 'url', '}]}'
    ) FROM documents, result;
$$;

CREATE FUNCTION check_importer_required_html_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run.id = NEW."runId"
            AND draft.binding #>> '{linkedHtml,children,0,kind}' = 'requiredDocument'
            AND draft.binding #> '{linkedHtml,children,0,maxBytes}' = '1048576'::jsonb
    ) THEN
        -- Slot one is larger only for the required document shape. Keep the existing archive rejection otherwise.
        IF NEW.position = 1 AND octet_length(NEW.body) > 524288 THEN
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
            AND proof.required ->> 'kind' = 'requiredDocument' AND proof.required -> 'maxBytes' = '1048576'::jsonb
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
                SELECT count(*) FROM (VALUES (0, proof.entry, 524288), (1, proof.child, 1048576))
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
                    AND source."leaseRecipeGeneration" = active.generation AND source."leaseRecipeRevision" = run.revision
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

CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_required_html_program_bound"
    AFTER INSERT OR UPDATE ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW
    EXECUTE FUNCTION check_importer_required_html_program_body();

COMMIT;

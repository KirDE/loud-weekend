-- Preserve the V1/V2 guards and the two earlier V3 packing layouts. A sequence still
-- has three payload slots and result position 3. ceil(50 MiB / 3) is the physical cap.
BEGIN;
SELECT pg_catalog.set_config('search_path', pg_catalog.format('%I, pg_temp', pg_catalog.current_schema()), true);

ALTER TABLE "ImporterRecipeCaptureBody"
    DROP CONSTRAINT "ImporterRecipeCaptureBody_body_check",
    ADD CONSTRAINT "ImporterRecipeCaptureBody_body_check" CHECK (octet_length("body") <= 17476267);

CREATE OR REPLACE FUNCTION check_importer_archive_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run."id" = NEW."runId" AND run."manifest" -> 'version' = '3'::jsonb
            AND draft.binding -> 'entryMaxBytes' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb)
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
            AND draft.binding -> 'entryMaxBytes' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb)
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
            AND octet_length(entry.body) BETWEEN 1 AND 10485760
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

CREATE OR REPLACE FUNCTION check_importer_required_html_program_body() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM "ImporterRecipeCaptureRun" run
        JOIN "ImporterRecipeDraft" draft USING ("sourceId", "revision")
        WHERE run.id = NEW."runId"
            AND draft.binding #>> '{linkedHtml,children,0,kind}' = 'requiredDocument'
            AND draft.binding #> '{linkedHtml,children,0,maxBytes}' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb)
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
            AND proof.required -> 'maxBytes' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb)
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
                    (0, proof.entry, 10485760),
                    (1, proof.child, 10485760))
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

CREATE OR REPLACE FUNCTION check_importer_program_pages() RETURNS trigger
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
    IF binding_data -> 'entryMaxBytes' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb) OR
       (binding_data #>> '{linkedHtml,children,0,kind}' = 'requiredDocument' AND
        binding_data #> '{linkedHtml,children,0,maxBytes}' IN
                ('1048576'::jsonb, '2097152'::jsonb, '10485760'::jsonb))
    THEN RETURN NEW; END IF;

    IF packed IS DISTINCT FROM (binding_data ? 'pageSequence') OR
        jsonb_typeof(m -> 'documents') IS DISTINCT FROM 'array' OR
        jsonb_array_length(m -> 'documents') NOT BETWEEN 1 AND
            (CASE WHEN packed THEN least(96, (binding_data #>> '{pageSequence,maxPages}')::integer) ELSE 3 END)
        OR (binding_data #>> '{linkedHtml,children,0,kind}' = 'requiredDocument'
            AND jsonb_array_length(m -> 'documents') <> 2)
    THEN RAISE EXCEPTION 'Invalid executable document count' USING ERRCODE = '23514'; END IF;

    IF packed THEN
        SELECT sum((part ->> 0)::integer) INTO total FROM jsonb_array_elements(m -> 'documents') part;
        IF total NOT BETWEEN 1572865 AND 52428800 OR m -> 'pageSequence' <> 'true'::jsonb THEN
            RAISE EXCEPTION 'Invalid large page sequence' USING ERRCODE = '23514';
        END IF;
        slot_bytes := CASE WHEN total <= 3145728 THEN 1048576 ELSE 17476267 END;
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
        IF (size_bytes BETWEEN 1 AND 10485760 AND doc -> 'bytes' = to_jsonb(size_bytes)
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
                    WHEN binding_data #>> '{linkedHtml,children,0,kind}' = 'requiredDocument' THEN
                        doc ->> 'format' = 'html' AND jsonb_array_length(pages) = 1
                        AND doc ->> 'url' = (binding_data ->> 'origin') ||
                            (binding_data #>> '{linkedHtml,children,0,targetPath}')
                        AND m -> 'linkedHtml' = jsonb_build_array(jsonb_build_object(
                            'role', binding_data #> '{linkedHtml,children,0,role}',
                            'outcome', 'approved', 'url', doc -> 'url'))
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
        IF charged > 52428800 THEN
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

COMMIT;

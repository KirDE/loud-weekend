-- The digest of a stored image.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Checks of single rows.
ALTER TABLE "Artist" ADD CONSTRAINT "Artist_spotifyFollowers_range"
  CHECK ("spotifyFollowers" >= 0 AND "spotifyFollowers" <= '9007199254740991'::bigint);
ALTER TABLE "Artist" ADD CONSTRAINT "Artist_spotifyPopularity_range"
  CHECK ("spotifyPopularity" >= 0 AND "spotifyPopularity" <= 100);
ALTER TABLE "ArtistRepertoire" ADD CONSTRAINT "ArtistRepertoire_provider_check"
  CHECK (provider = ANY (ARRAY['spotify'::text, 'youtube_music'::text]));
ALTER TABLE "ArtistText" ADD CONSTRAINT "ArtistText_language_check"
  CHECK (language = ANY (ARRAY['en'::text, 'de'::text, 'ru'::text]));
ALTER TABLE "AssetBlob" ADD CONSTRAINT "AssetBlob_digest_check"
  CHECK (sha256::text = encode(digest(bytes, 'sha256'::text), 'hex'::text));
ALTER TABLE "AssetBlob" ADD CONSTRAINT "AssetBlob_mime_type_check"
  CHECK ("mimeType" = ANY (ARRAY['image/png'::text, 'image/jpeg'::text, 'image/webp'::text]));
ALTER TABLE "AssetBlob" ADD CONSTRAINT "AssetBlob_sha256_format_check"
  CHECK (sha256 ~ '^[0-9a-f]{64}$'::text);
ALTER TABLE "AssetBlob" ADD CONSTRAINT "AssetBlob_size_check"
  CHECK ("sizeBytes" >= 1 AND "sizeBytes" <= 2097152 AND "sizeBytes" = octet_length(bytes));
ALTER TABLE "CorrectionReport" ADD CONSTRAINT "CorrectionReport_decision_check"
  CHECK (status = 'PENDING'::"CorrectionStatus" AND "reviewedAt" IS NULL AND "reviewerId" IS NULL OR status <> 'PENDING'::"CorrectionStatus" AND "reviewedAt" IS NOT NULL AND "reviewerId" IS NOT NULL);
ALTER TABLE "CorrectionReport" ADD CONSTRAINT "CorrectionReport_target_check"
  CHECK ("artistId" IS NOT NULL AND "editionId" IS NULL AND "editionYear" IS NULL AND kind = 'IDENTITY'::"CorrectionKind" OR "artistId" IS NULL AND "editionId" IS NOT NULL AND "editionYear" IS NOT NULL AND kind <> 'IDENTITY'::"CorrectionKind");
ALTER TABLE "EditionCampingFact" ADD CONSTRAINT "EditionCampingFact_shape_check"
  CHECK (field = 'arrival'::"EditionCampingField" AND "earliestDate" IS NOT NULL AND "descriptionEn" IS NULL AND "descriptionDe" IS NULL AND "descriptionRu" IS NULL OR field <> 'arrival'::"EditionCampingField" AND "earliestDate" IS NULL AND "descriptionEn" IS NOT NULL AND "descriptionDe" IS NOT NULL AND "descriptionRu" IS NOT NULL);
ALTER TABLE "EditionLifecycleReviewDecision" ADD CONSTRAINT "EditionLifecycleReviewDecision_decision_check"
  CHECK (decision = ANY (ARRAY['approve'::text, 'reject'::text]));
ALTER TABLE "EditionSaleStart" ADD CONSTRAINT "EditionSaleStart_opensAt_check"
  CHECK ("opensAt" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'::text);
ALTER TABLE "EditionVenue" ADD CONSTRAINT "EditionVenue_coordinate_check"
  CHECK (latitude >= '-85.051129'::numeric::double precision AND latitude <= 85.051129::double precision AND longitude >= '-180'::integer::double precision AND longitude <= 180::double precision);
ALTER TABLE "FestivalEdition" ADD CONSTRAINT "FestivalEdition_date_order_check"
  CHECK ("startDate" <= "endDate");
ALTER TABLE "FestivalPlaylistLink" ADD CONSTRAINT "FestivalPlaylistLink_provider_check"
  CHECK (provider = ANY (ARRAY['spotify'::text, 'youtube_music'::text]));
ALTER TABLE "FestivalSource" ADD CONSTRAINT "FestivalSource_cadenceSeconds_check"
  CHECK ("cadenceSeconds" IS NULL OR "cadenceSeconds" > 0);
ALTER TABLE "FestivalSource" ADD CONSTRAINT "FestivalSource_consecutiveFailures_check"
  CHECK ("consecutiveFailures" >= 0);
ALTER TABLE "FestivalSource" ADD CONSTRAINT "FestivalSource_lease_receipt_has_pin_check"
  CHECK ("leaseRecipeAttemptId" IS NULL OR "leaseRecipeRevision" IS NOT NULL);
ALTER TABLE "FestivalSource" ADD CONSTRAINT "FestivalSource_lease_recipe_pin_check"
  CHECK ("leaseRecipeRevision" IS NULL AND "leaseRecipeGeneration" IS NULL OR "leaseRecipeRevision" IS NOT NULL AND "leaseRecipeRevision" > 0 AND "leaseRecipeGeneration" IS NOT NULL AND "leaseRecipeGeneration" > 0 AND "leaseOwner" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL);
ALTER TABLE "GeographicOrigin" ADD CONSTRAINT "GeographicOrigin_coordinate_bounds"
  CHECK (latitude >= '-90'::integer::double precision AND latitude <= 90::double precision AND longitude >= '-180'::integer::double precision AND longitude <= 180::double precision);
ALTER TABLE "ImporterRecipeActivation" ADD CONSTRAINT "ImporterRecipeActivation_generation_check"
  CHECK (generation > 0);
ALTER TABLE "ImporterRecipeCaptureBody" ADD CONSTRAINT "ImporterRecipeCaptureBody_body_check"
  CHECK (octet_length(body) <= 17476267);
ALTER TABLE "ImporterRecipeCaptureBody" ADD CONSTRAINT "ImporterRecipeCaptureBody_position_check"
  CHECK ("position" >= 0 AND "position" <= 3);
ALTER TABLE "ImporterRecipeCaptureRun" ADD CONSTRAINT "ImporterRecipeCaptureRun_check"
  CHECK ("expiresAt" > "recordedAt");
ALTER TABLE "ImporterRecipeCaptureRun" ADD CONSTRAINT "ImporterRecipeCaptureRun_manifestSha256_check"
  CHECK ("manifestSha256" ~ '^[0-9a-f]{64}$'::text);
ALTER TABLE "ImporterRecipeCaptureRun" ADD CONSTRAINT "ImporterRecipeCaptureRun_manifest_check"
  CHECK (octet_length(manifest::text) <= 32768);
ALTER TABLE "ImporterRecipeDraft" ADD CONSTRAINT "ImporterRecipeDraft_revision_check"
  CHECK (revision > 0);
ALTER TABLE "ImporterRecipeOriginBudget" ADD CONSTRAINT "ImporterRecipeOriginBudget_check"
  CHECK ((owner IS NULL) = ("expiresAt" IS NULL));
ALTER TABLE "ImporterRecipeOriginBudget" ADD CONSTRAINT "ImporterRecipeOriginBudget_retryAtMs_check"
  CHECK ("retryAtMs" >= 0 AND "retryAtMs" <= '9007199254740991'::bigint);
ALTER TABLE "ImporterRecipeTemplate" ADD CONSTRAINT "ImporterRecipeTemplate_revision_check"
  CHECK (revision > 0);
ALTER TABLE "LineupDayRecipe" ADD CONSTRAINT "LineupDayRecipe_code_check"
  CHECK ((program IS NULL) = (verification IS NULL));
ALTER TABLE "NotificationEvent" ADD CONSTRAINT "NotificationEvent_artist_scope_check"
  CHECK ("artistId" IS NULL OR type = 'ARTIST_ADDED'::"NotificationEventType");
ALTER TABLE "ProductEventDaily" ADD CONSTRAINT "ProductEventDaily_count_check"
  CHECK (count >= 0);
ALTER TABLE "ProductEventDaily" ADD CONSTRAINT "ProductEventDaily_locale_check"
  CHECK (locale::text = ANY (ARRAY['en'::character varying, 'de'::character varying, 'ru'::character varying]::text[]));
ALTER TABLE "RecipeAttemptCost" ADD CONSTRAINT "RecipeAttemptCost_requests_check"
  CHECK (requests >= 0);
ALTER TABLE "RecipeAttemptCost" ADD CONSTRAINT "RecipeAttemptCost_responseBytes_check"
  CHECK ("responseBytes" >= 0);
ALTER TABLE "RecipeAttemptPin" ADD CONSTRAINT "RecipeAttemptPin_generation_check"
  CHECK (generation > 0);
ALTER TABLE "TicketOfferReviewDecision" ADD CONSTRAINT "TicketOfferReviewDecision_decision_check"
  CHECK (decision = ANY (ARRAY['approve'::text, 'reject'::text]));
ALTER TABLE "TimetablePerformance" ADD CONSTRAINT "TimetablePerformance_verified_window_check"
  CHECK ("startsAt" IS NULL AND "endsAt" IS NULL OR "startsAt" IS NOT NULL AND "endsAt" IS NOT NULL AND "endsAt" > "startsAt" AND status = 'ANNOUNCED'::"LineupEntryStatus");
ALTER TABLE "User" ADD CONSTRAINT "User_language_check"
  CHECK (language = ANY (ARRAY['en'::text, 'de'::text, 'ru'::text]));

-- Unique among some rows only.
CREATE UNIQUE INDEX "AdminAuditEntry_recipe_rejection_target_key" ON "AdminAuditEntry" USING btree (target)
  WHERE action = 'ingestion.recipe.reject'::text;
CREATE UNIQUE INDEX "FestivalEdition_current_festivalId_key" ON "FestivalEdition" USING btree ("festivalId")
  WHERE "recordState" = 'CURRENT'::"EditionRecordState";
CREATE UNIQUE INDEX "NotificationPreference_global_key" ON "NotificationPreference" USING btree ("userId", "eventType", channel)
  WHERE "festivalId" IS NULL;

-- Finds a place by the start of its name, whatever the collation of the database.
DROP INDEX "GeographicOrigin_searchName_prefix_idx";
CREATE INDEX "GeographicOrigin_searchName_prefix_idx" ON "GeographicOrigin" ("searchName" text_pattern_ops);

-- A claim stores the lease before the attempt that it refers to.
ALTER TABLE "FestivalSource" ALTER CONSTRAINT "FestivalSource_leaseRecipeAttemptId_fkey" DEFERRABLE INITIALLY DEFERRED;

-- Functions of the triggers.
CREATE OR REPLACE FUNCTION public.importer_archive_program_manifest_text(manifest jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.importer_program_seal(value jsonb)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE STRICT
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.importer_required_html_manifest_text(manifest jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.keep_archived_festival()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW."recordState" = 'ARCHIVED' THEN
    INSERT INTO "EditionArchivedFestival"
      ("editionId", "name", "country", "countryCode", "city", "officialUrl", "latitude", "longitude")
    SELECT NEW."id", "name", "country", "countryCode", "city", "officialUrl", "latitude", "longitude"
    FROM "Festival" WHERE "id" = NEW."festivalId"
    ON CONFLICT ("editionId") DO NOTHING;
  ELSE
    DELETE FROM "EditionArchivedFestival" WHERE "editionId" = NEW."id";
  END IF;
  RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.notification_activation_time()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NEW.enabled AND NOT OLD.enabled THEN
    NEW."activatedAt" = timezone('UTC', clock_timestamp());
  ELSE
    NEW."activatedAt" = OLD."activatedAt";
  END IF;
  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_admin_audit_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'AdminAuditEntry is append-only';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_asset_blob_update()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'AssetBlob rows are immutable';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_catalog_publication_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'CatalogPublication is append-only';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_importer_recipe_capture_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'Importer recipe captures cannot be changed';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_importer_recipe_draft_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'Importer recipe drafts are immutable';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_importer_recipe_template_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    RAISE EXCEPTION 'Importer recipe templates are immutable';
END;
$function$;

CREATE OR REPLACE FUNCTION public.reject_submission_audit_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$ BEGIN RAISE EXCEPTION 'Festival submission audit entries are append-only'; END; $function$;

CREATE OR REPLACE FUNCTION public.check_importer_archive_entry_body()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
$function$;

CREATE OR REPLACE FUNCTION public.check_importer_archive_program_body()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET join_collapse_limit TO '1'
AS $function$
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
            AND (edition."recordState" = 'CURRENT' OR edition."recordState" = 'TRACKING'
            AND EXISTS (SELECT 1 FROM "EditionProvenance" evidence
                WHERE evidence."editionId" = edition.id AND evidence.field = 'onboarding')) AND edition.year = source."editionYear"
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
$function$;

CREATE OR REPLACE FUNCTION public.check_importer_program_pages()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET join_collapse_limit TO '1'
AS $function$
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
                               AND doc ->> 'format' = coalesce(route ->> 'format', 'html')))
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
          AND (edition."recordState" = 'CURRENT' OR edition."recordState" = 'TRACKING'
            AND EXISTS (SELECT 1 FROM "EditionProvenance" evidence
                WHERE evidence."editionId" = edition.id AND evidence.field = 'onboarding')) AND edition.year = source."editionYear"
          AND binding_data -> 'editionYear' = to_jsonb(edition.year)
          AND source."parserKey" IS NOT NULL
          AND (source."requestHeaders" IS NULL OR source."requestHeaders" = 'null'::jsonb)
          AND source."fetchUrl" IS NOT DISTINCT FROM
              CASE WHEN binding_data -> 'registeredFetchUrl' = 'true'::jsonb
                THEN pages #>> '{0,acquisition,requestedUrl}' END
          AND (binding_data ? 'linkedText'
              OR binding_data #> '{pageSequence,routes}' @> '[{"format": "text"}]'::jsonb
              OR source."followLinkPattern" IS NOT DISTINCT FROM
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
                proof.approval #>> '{authority,evidenceAuthority,camping,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,arrival,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,venue,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,overview,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,saleStart,sha256}',
                proof.approval #>> '{authority,evidenceAuthority,ticketCategories,sha256}')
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
$function$;

CREATE OR REPLACE FUNCTION public.check_importer_required_html_program_body()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET join_collapse_limit TO '1'
AS $function$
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
            AND source."cadenceSeconds" > 0 AND (edition."recordState" = 'CURRENT' OR edition."recordState" = 'TRACKING'
            AND EXISTS (SELECT 1 FROM "EditionProvenance" evidence
                WHERE evidence."editionId" = edition.id AND evidence.field = 'onboarding'))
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
$function$;


-- Append-only tables and rules across rows.
CREATE TRIGGER "AdminAuditEntry_immutable_delete"
  BEFORE DELETE ON "AdminAuditEntry" FOR EACH ROW
  EXECUTE FUNCTION reject_admin_audit_mutation();
CREATE TRIGGER "AdminAuditEntry_immutable_update"
  BEFORE UPDATE ON "AdminAuditEntry" FOR EACH ROW
  EXECUTE FUNCTION reject_admin_audit_mutation();
CREATE TRIGGER artist_watch_activation
  BEFORE UPDATE ON "ArtistWatch" FOR EACH ROW
  EXECUTE FUNCTION notification_activation_time();
CREATE TRIGGER "AssetBlob_immutable_update"
  BEFORE UPDATE ON "AssetBlob" FOR EACH ROW
  EXECUTE FUNCTION reject_asset_blob_update();
CREATE TRIGGER "CatalogPublication_immutable_delete"
  BEFORE DELETE ON "CatalogPublication" FOR EACH ROW
  EXECUTE FUNCTION reject_catalog_publication_mutation();
CREATE TRIGGER "CatalogPublication_immutable_update"
  BEFORE UPDATE ON "CatalogPublication" FOR EACH ROW
  EXECUTE FUNCTION reject_catalog_publication_mutation();
CREATE TRIGGER "FestivalEdition_keep_archived_festival"
  AFTER INSERT OR UPDATE OF "recordState" ON "FestivalEdition" FOR EACH ROW
  EXECUTE FUNCTION keep_archived_festival();
CREATE TRIGGER "FestivalSubmissionAudit_no_delete"
  BEFORE DELETE ON "FestivalSubmissionAudit" FOR EACH ROW
  EXECUTE FUNCTION reject_submission_audit_mutation();
CREATE TRIGGER "FestivalSubmissionAudit_no_update"
  BEFORE UPDATE ON "FestivalSubmissionAudit" FOR EACH ROW
  EXECUTE FUNCTION reject_submission_audit_mutation();
CREATE TRIGGER "ImporterRecipeCaptureBody_archive_bound"
  BEFORE INSERT ON "ImporterRecipeCaptureBody" FOR EACH ROW
  WHEN (octet_length(new.body) > 524288 AND new."position" <> 1)
  EXECUTE FUNCTION check_importer_archive_entry_body();
CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_archive_program_bound"
  AFTER INSERT ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION check_importer_archive_program_body();
CREATE TRIGGER "ImporterRecipeCaptureBody_immutable"
  BEFORE UPDATE ON "ImporterRecipeCaptureBody" FOR EACH ROW
  EXECUTE FUNCTION reject_importer_recipe_capture_change();
CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_program_pages"
  AFTER INSERT ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION check_importer_program_pages();
CREATE CONSTRAINT TRIGGER "ImporterRecipeCaptureBody_required_html_program_bound"
  AFTER INSERT OR UPDATE ON "ImporterRecipeCaptureBody" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  EXECUTE FUNCTION check_importer_required_html_program_body();
CREATE TRIGGER "ImporterRecipeCaptureRun_immutable"
  BEFORE DELETE OR UPDATE ON "ImporterRecipeCaptureRun" FOR EACH ROW
  EXECUTE FUNCTION reject_importer_recipe_capture_change();
CREATE TRIGGER "ImporterRecipeDraft_immutable"
  BEFORE DELETE OR UPDATE ON "ImporterRecipeDraft" FOR EACH ROW
  EXECUTE FUNCTION reject_importer_recipe_draft_change();
CREATE TRIGGER "ImporterRecipeTemplate_immutable"
  BEFORE DELETE OR UPDATE ON "ImporterRecipeTemplate" FOR EACH ROW
  EXECUTE FUNCTION reject_importer_recipe_template_change();
CREATE TRIGGER notification_preference_activation
  BEFORE UPDATE ON "NotificationPreference" FOR EACH ROW
  EXECUTE FUNCTION notification_activation_time();
CREATE TRIGGER "RecipeAttemptPin_immutable"
  BEFORE DELETE OR UPDATE ON "RecipeAttemptPin" FOR EACH ROW
  EXECUTE FUNCTION reject_importer_recipe_draft_change();

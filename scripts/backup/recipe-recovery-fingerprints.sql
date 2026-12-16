-- Run in the same PostgreSQL snapshot as the backup.
-- This returns aggregate SHA-256 values and counts, never identifiers or payloads.
\if :{?recipe_recovery_version}
\else
\set recipe_recovery_version 7
\endif
SET search_path TO pg_catalog, public;
SET TIME ZONE 'UTC';
SET DateStyle TO 'ISO, YMD';
SET bytea_output TO 'hex';
SET extra_float_digits TO 3;

WITH recipe_sources AS (
  SELECT "sourceId" FROM public."ImporterRecipeDraft"
  UNION
  SELECT "sourceId" FROM public."ImporterRecipeActivation"
),
recipe_audits AS (
  SELECT * FROM public."AdminAuditEntry"
  WHERE action LIKE 'importer.recipe.%' OR action LIKE 'ingestion.recipe.%'
),
recipe_attempts AS (
  SELECT * FROM public."IngestionAttempt" AS attempt
  WHERE attempt."recipeCaptureId" IS NOT NULL
     OR attempt.id IN (SELECT target FROM recipe_audits WHERE action = 'ingestion.recipe.archive-fetch-failed')
),
recipe_publications AS (
  SELECT * FROM public."CatalogPublication"
  WHERE "sourceId" LIKE ANY (ARRAY['recipe-review:%', 'recipe-review-ticket-status:%', 'recipe-review-headliners:%'])
     OR (:'recipe_recovery_version'::integer >= 2 AND "sourceId" IN (
       SELECT 'ingestion:' || candidate.id FROM public."IngestionCandidate" AS candidate
       JOIN recipe_attempts AS attempt ON attempt.id = candidate."attemptId"
       WHERE attempt."recipeCaptureId" IS NOT NULL
     ))
),
recipe_playlist_refreshes AS (
  SELECT * FROM public."CatalogPlaylistRefresh"
  WHERE "publicationId" IN (SELECT id FROM recipe_publications)
),
scopes(scope) AS (
  VALUES ('FestivalSource'), ('ImporterRecipeDraft'), ('ImporterRecipeActivation'), ('RecipeAttemptPin'),
         ('ImporterRecipeCaptureRun'), ('ImporterRecipeCaptureBody'), ('IngestionRun'), ('IngestionAttempt'),
         ('IngestionCandidate'), ('AdminAuditEntry'), ('CatalogPublication'), ('CatalogPlaylistRefresh'),
         ('IngestionNotificationOutbox'), ('OperationalState'), ('ImporterRecipeOriginBudget')
),
records(scope, payload) AS (
  SELECT 'FestivalSource', to_jsonb(row) FROM public."FestivalSource" AS row
  WHERE row.id IN (SELECT "sourceId" FROM recipe_sources)
  UNION ALL
  SELECT 'ImporterRecipeDraft', to_jsonb(row) FROM public."ImporterRecipeDraft" AS row
  UNION ALL
  SELECT 'ImporterRecipeActivation', to_jsonb(row) FROM public."ImporterRecipeActivation" AS row
  UNION ALL
  SELECT 'ImporterRecipeOriginBudget', to_jsonb(row) FROM public."ImporterRecipeOriginBudget" AS row
  UNION ALL
  SELECT 'RecipeAttemptPin', to_jsonb(row) FROM public."RecipeAttemptPin" AS row
  UNION ALL
  SELECT 'ImporterRecipeCaptureRun', to_jsonb(row) FROM public."ImporterRecipeCaptureRun" AS row
  UNION ALL
  SELECT 'ImporterRecipeCaptureBody',
         jsonb_build_array("runId", position, octet_length(body), encode(sha256(body), 'hex'))
  FROM public."ImporterRecipeCaptureBody"
  UNION ALL
  SELECT 'IngestionRun', to_jsonb(row) FROM public."IngestionRun" AS row
  WHERE row.id IN (SELECT "runId" FROM recipe_attempts)
  UNION ALL
  SELECT 'IngestionAttempt', to_jsonb(row) FROM recipe_attempts AS row
  UNION ALL
  SELECT 'IngestionCandidate', to_jsonb(row) FROM public."IngestionCandidate" AS row
  WHERE row."attemptId" IN (SELECT id FROM recipe_attempts)
  UNION ALL
  SELECT 'AdminAuditEntry', to_jsonb(row) FROM recipe_audits AS row
  UNION ALL
  SELECT 'CatalogPublication', to_jsonb(row) FROM recipe_publications AS row
  UNION ALL
  SELECT 'CatalogPlaylistRefresh', to_jsonb(row) FROM recipe_playlist_refreshes AS row
  UNION ALL
  SELECT 'IngestionNotificationOutbox', to_jsonb(row) FROM public."IngestionNotificationOutbox" AS row
  WHERE row."publicationId" IN (SELECT id FROM recipe_publications)
  UNION ALL
  SELECT 'OperationalState', to_jsonb(row) FROM public."OperationalState" AS row
  WHERE key LIKE 'import-event-recipe-%'
     OR key LIKE 'import-date-review-v1-recipe-%'
     OR key LIKE 'import-candidate-review-v1-recipe-%'
     OR (:'recipe_recovery_version'::integer >= 3 AND key LIKE 'import-candidate-diagnostic-v1-recipe-%')
     OR (:'recipe_recovery_version'::integer >= 4 AND key LIKE 'import-candidate-admission-warning-v1-recipe-%')
     OR (:'recipe_recovery_version'::integer >= 5 AND key LIKE 'import-candidate-roster-v1-recipe-%')
     OR (:'recipe_recovery_version'::integer >= 6 AND key LIKE 'import-candidate-review-v2-recipe-%')
     OR (:'recipe_recovery_version'::integer >= 7 AND key LIKE 'import-candidate-page-roster-v1-recipe-%')
     OR key LIKE 'recipe-early-observation-%'
     OR key LIKE 'recipe-archive-episode-%'
     OR key LIKE 'import-dispatch-%'
     OR key IN (
       SELECT prefix || refresh.id FROM recipe_playlist_refreshes AS refresh
       CROSS JOIN (VALUES
         ('playlist-provider:v1:spotify:'),
         ('playlist-provider:v1:youtube_music:'),
         ('playlist-discovery:spotify:v1:')
       ) AS checkpoint(prefix)
     )
),
digests AS (
  SELECT scope, encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') AS digest FROM records
),
-- Hash fixed-width row digests in 256 prefix buckets, rather than assembling a scope's rows in one value.
buckets AS (
  SELECT scope, left(digest, 2) AS prefix, count(*) AS rows,
         encode(sha256(convert_to(string_agg(digest, '' ORDER BY digest COLLATE "C"), 'UTF8')), 'hex') AS digest
  FROM digests
  GROUP BY scope, left(digest, 2)
),
fingerprints AS (
  SELECT s.scope, coalesce(sum(b.rows), 0) AS rows,
         encode(sha256(convert_to(coalesce(string_agg(
           b.prefix || ':' || b.rows || ':' || b.digest, ',' ORDER BY b.prefix COLLATE "C"
         ), ''), 'UTF8')), 'hex') AS sha256
  FROM scopes AS s LEFT JOIN buckets AS b USING (scope)
  GROUP BY s.scope
)
SELECT jsonb_build_object('version', :'recipe_recovery_version'::integer, 'fingerprints',
         jsonb_object_agg(scope, jsonb_build_object('rows', rows, 'sha256', sha256)))
FROM fingerprints;

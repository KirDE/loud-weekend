-- Read-only. Run it on the production database before the release that contains the migration
-- 20261224115612_edition_constraints. Each row stops that migration; no rows mean that it can run.
-- After a failed attempt, correct the listed editions and run
-- `npx prisma7 migrate resolve --rolled-back 20261224115612_edition_constraints` before the next deployment.
SELECT "slug", "year", "recordState", "startDate", "endDate"
FROM (
  SELECT festival."slug", edition.*,
    count(*) FILTER (WHERE edition."recordState" = 'CURRENT')
      OVER (PARTITION BY edition."festivalId") AS "currentEditions"
  FROM "FestivalEdition" AS edition
  JOIN "Festival" AS festival ON festival."id" = edition."festivalId"
) AS editions
WHERE "startDate" > "endDate" OR ("recordState" = 'CURRENT' AND "currentEditions" > 1)
ORDER BY "slug", "year";

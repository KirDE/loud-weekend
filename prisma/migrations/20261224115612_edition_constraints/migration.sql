-- docs/edition-constraints-preflight.sql lists the rows that stop this migration.
-- As one statement, a stopped migration leaves nothing behind and the log names the violated rule.
DO $$
BEGIN
  CREATE UNIQUE INDEX "FestivalEdition_current_festivalId_key"
    ON "FestivalEdition" ("festivalId") WHERE "recordState" = 'CURRENT';

  ALTER TABLE "FestivalEdition"
    ADD CONSTRAINT "FestivalEdition_date_order_check" CHECK ("startDate" <= "endDate");
END
$$;

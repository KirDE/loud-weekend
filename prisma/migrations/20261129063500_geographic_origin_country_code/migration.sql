-- Country-scoped availability must not sweep earlier country generations.
-- Standalone concurrent index creation keeps gazetteer writers online during rollout.
CREATE INDEX CONCURRENTLY "GeographicOrigin_countryCode_idx"
  ON "GeographicOrigin" ("countryCode");

# Ingestion source health

Scheduled ingestion runs inside production and stores attempts, candidates, evidence, changes and the
state of each source in PostgreSQL. One source runs per call. A failure affects only that source.

- A failed check retries after 1 hour, 6 hours, 1 day, 3 days and then weekly. A response with
  `Retry-After` can move the retry later. A deferred check is not a failure and creates no candidate.
- An unexpected error in a scheduled check is a failed check too (`post_attempt_error`), so the next due
  source can run. A page that the importer's own parser cannot process is a `parser_error`.
- If the catalogue or the review state no longer matches when the result is staged for review, the source
  becomes due again after 30 seconds. This is not a failure. If the importer cannot record the result of
  a check, it only releases the source and leaves its schedule unchanged.
- After 21 days of failures the source is marked deprecated. Its weekly checks continue, and the next
  success clears the mark. Published facts stay. The site shows an edition as deprecated only when all
  its enabled sources are.
- A successful check without changes counts as a success and resets the failures.
- `scripts/ingest-festivals.mjs` writes one `summary.json` per call with the outcome and its reason. A failed
  source ends the call with exit code 2. The summary contains no address, credential or page text.

## Sources the importer cannot claim

`due-health` returns counts only. `unknownParserKeys` counts enabled sources without a selected recipe or
with an incomplete configuration. The importer never claims these sources and reports no failure for them,
so the count must be zero. The [review queue](ingestion-agent-review.md) lists each of them as an
`unverified_source`. [Select a recipe](ingestion-persistence.md#administrator-recipe-api) or disable the source.
The other due and lease counts cover claimable sources only.

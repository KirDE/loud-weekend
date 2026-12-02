# Ingestion persistence operations

PostgreSQL is the system of record for every ingestion run, attempt, immutable candidate,
bounded evidence excerpt and normalized diff. GitHub artifacts are optional 30-day diagnostic
exports. The workflow requires `DATABASE_URL` and creates the run before any network request.

Database backups follow the production PostgreSQL encrypted daily-backup policy, with restore
tests at least quarterly. Run and candidate metadata is retained indefinitely for audit lineage.
Evidence excerpts are limited to 2,000 characters and must not contain credentials or user data;
full HTML is not stored. Operators may delete diagnostic artifacts after 30 days. A scheduled
cleanup may remove evidence excerpts older than 24 months only after preserving hashes, diffs,
decisions, candidate lineage, and run counters. Review/publication rows must never be rewritten;
new decisions supersede prior candidate versions.

Operational queries are exported by `lib/ingestion/repository.ts`: latest result, run history,
candidate history and diff history per festival. `IngestionSourceState.lastSuccessfulCheck` is
updated in the same transaction as every successful attempt, so scheduling survives deployments.

For bounded, read-only agent triage exports and the independent verification workflow,
see [Agent-owned ingestion review queue](ingestion-agent-review.md).

## Register an official organizer guidance source

Operators can register a missing camping, overview, admission or rail-shuttle source without inserting catalogue facts.
Use the deployed runtime's DB capability; this is not a new public endpoint or an agent role grant.
The exact URL must already be registered in the relevant adapter. Festival identity, official host and current edition
must match; camping and overview also check location. Arbitrary URLs, archive editions and caller facts are rejected.
For Pol’and’Rock, use `--kind=admission` with the exact [newsroom URL](polandrock-admission-source.md).
This creates a separate weekly `html_fallback` source without fetch overrides or changes to the roster source.
For Graspop rail transfers, use `--kind=rail-shuttle` with the adapter's exact
[organizer shuttle page](https://www.graspop.be/en/info/shuttles). This creates a separate
`manual_review` source; it does not replace the festival essentials binding.
The operator timetable is corroborating evidence, not a registrable source.
The collector requires a verified edition date interval and will not publish guidance automatically.

Run a read-only plan with the real slug, edition ID/year, adapter URL and deployed commit:

```sh
cd /opt/festival-radar/current
.runtime/node --env-file=/opt/festival-radar/shared/production.env \
  scripts/register-organizer-guidance.mjs --kind=camping --slug="$festival_slug" \
  --edition="$edition_id" --year="$edition_year" --source="$adapter_url" --commit="$deployed_commit"
```

The CLI reads the deployed commit marker when it is not already set in the environment.
The environment file is loaded by the runtime without printing credentials.

Review the returned configuration and fingerprint. Repeat the same command with
`--apply="$plan_fingerprint"` to create only the missing source, its native due schedule and an audit receipt.
Apply rechecks the deployed commit and edition/configuration in a serializable transaction.
It never fetches a page, approves a candidate, changes canonical facts or creates provider jobs.
Existing conflicting, disabled, leased, failing or legacy configurations require their own recovery workflow.
An identical configuration is a read-only no-op; its schedule, history and backoff are never reset.
If the outcome is uncertain, reconcile the exact source and audit receipt before retrying. A concurrent
serialization failure can be retried only after this reconciliation and a fresh plan.

After registration, let the existing native worker collect normally. Inspect only the exact new case;
use protected candidate review/publication and public readback before calling the task delivered.
Registration alone is not evidence of published camping facts or a complete editorial overview.
The native CLI tests use a disposable database; never exercise registration on production as a test.

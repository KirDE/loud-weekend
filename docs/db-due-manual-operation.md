# Database scheduler operations

The root-owned `start-db-due COMMIT health|ingest|drain` wrapper checks the exact
active release and serializes with deployment. Source fetching also holds the
shared source-fetch lock. Only the fixed `due-health` and `due-scheduler-health`
operations are exposed through the deploy-user activation entrypoint.

`due-health` returns count-only database health. `due-scheduler-health` returns
bounded timer/service and heartbeat status. No command exposes private artifacts,
credentials, raw systemd output or arbitrary shell arguments.

The scheduled tick runs one bounded database-due fetch and drains notifications
on idle and failed fetches. Its audited heartbeat distinguishes fetch and drain
errors. The tick audit may include a fixed `stage` on fetch-side failure:
`claim` (claiming a due source failed), `source_setup` (its stored recipe is not usable),
`capture_cleanup`, `fetch` or `extraction`; raw child diagnostics are not forwarded.
Missing or stale heartbeat evidence is not healthy. Paused timers remain
paused across deployment; exact release and database health are required to rearm
a timer that was previously active.

Ingestion runs of the scheduled tick have the trigger `SCHEDULE`, even if an
administrator made the source due early; that action keeps its own audit entry.
The `ingest` operation, a direct importer call and an administrator refresh have
the trigger `MANUAL`. The trigger does not decide whether a result is published.
Runs that earlier releases stored as `MANUAL` are not rewritten.
